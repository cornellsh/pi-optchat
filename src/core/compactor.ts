import type { Api, AssistantMessage, Message, Model, Models, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { COMPACT, compaction, IMPORT_GUIDANCE, summaryLimit, tooLong } from './prompts.ts';
import { bytes, cut, NODE, Refused, withoutImportHeads, type Compressor } from './memory.ts';
import { cachePayload, splitView } from './cache.ts';
import { ref } from './images.ts';
import { providerPause } from './provider-pause.ts';

/** pi-ai adapters that send their HTTP requests through `options.fetch`, so a refused request's headers can be read. */
const FETCHING = new Set<string>(['anthropic-messages', 'openai-completions', 'openai-responses', 'azure-openai-responses']);

/** The longest line kept without asking again, unless the host sets its own (Pi's "Summary size tolerance"). */
export const ACCEPTED_BYTES = NODE * 1.25;
const WARM_MS = 4 * 60_000; // Anthropic's short cache lives 5 minutes from its last use.

/** Parallel calls can't read a cache entry that isn't written yet, so one call primes a cold prefix and the rest wait until it answers.
 * Parallel compactions end their views at different messages, so a call also waits for a primer of a shorter prefix of its own view. */
function primeFirst() {
  const warm = new Map<string, number | Promise<void>>();
  return async (prefix: string, signal: AbortSignal) => {
    const priming = () => { for (const [k, state] of warm) if (typeof state !== 'number' && prefix.startsWith(k)) return state; };
    for (let state = warm.get(prefix) ?? priming(); state !== undefined; state = warm.get(prefix) ?? priming()) {
      if (typeof state === 'number') { if (Date.now() - state < WARM_MS) break; warm.delete(prefix); continue; }
      // A cancelled waiter leaves at once instead of waiting for someone else's primer.
      signal.throwIfAborted();
      let wake = () => {};
      const aborted = new Promise<void>(resolve => { wake = resolve; });
      signal.addEventListener('abort', wake, { once: true });
      await Promise.race([state, aborted]);
      signal.removeEventListener('abort', wake);
      signal.throwIfAborted();
    }
    let release = () => {};
    const pending = warm.has(prefix) ? undefined : new Promise<void>(resolve => { release = resolve; });
    if (pending) warm.set(prefix, pending);
    return (ok: boolean) => {
      if (ok) { for (const [k, at] of warm) if (typeof at === 'number' && Date.now() - at >= WARM_MS) warm.delete(k); warm.set(prefix, Date.now()); }
      else if (warm.get(prefix) === pending) warm.delete(prefix);
      release();
    };
  };
}
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  signal?.throwIfAborted();
  const abort = () => { clearTimeout(timer); reject(signal?.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
  signal?.addEventListener('abort', abort, { once: true });
});
/** Whether a failed reply is worth asking again: pi-ai's `isRetryableAssistantError`, passed in by the host. */
export type Retryable = (reply: AssistantMessage) => boolean;
/** Pi's agent loop retries a dropped connection itself; streamSimple doesn't, so a transient error is asked again before it surfaces. */
export async function retryTransient(ask: () => Promise<AssistantMessage>, onReply: (reply: AssistantMessage) => void, retryable: Retryable,
  delays: readonly number[] = [1000, 2000], signal?: AbortSignal) {
  for (let retry = 0; ; retry++) {
    const reply = await ask();
    onReply(reply);
    if (retry >= delays.length || !retryable(reply)) return reply;
    await sleep(delays[retry], signal);
  }
}

/** The compactor's model for one call, as the host resolves it: `stream` is pi-ai's `Models.streamSimple`, or Pi's
 * `ModelRegistry.streamSimple`, which has its shape. */
export interface CompactorModel { model: Model<Api>; reasoning?: SimpleStreamOptions['reasoning']; stream: Models['streamSimple'] }
export interface CompressorOptions {
  /** Resolves the model for each call, so a settings change applies to the next summary. Throws if it is unavailable. */
  model: () => CompactorModel;
  retryable: Retryable;
  onUsage?: (reply: AssistantMessage) => void;
  /** The headers of each answer the provider starts, which is where it says how much of a subscription's limits is used. */
  onHeaders?: (headers: Record<string, string>) => void;
  /** The longest line kept without a retry; ACCEPTED_BYTES unless the host has a setting for it. */
  accepted?: () => number;
  retryDelays?: readonly number[];
  /** The compactor's system prompt: COMPACT, unless the host's chat isn't one user and OptChat. */
  system?: string;
}

/** Builds summary lines with the model `model` resolves. The model is asked for 512 bytes. */
export function createCompressor({ model: resolve, retryable: hostRetryable, onUsage = () => {}, onHeaders, accepted = () => ACCEPTED_BYTES, retryDelays,
  system = COMPACT }: CompressorOptions): Compressor {
  const gate = primeFirst();
  return async (input, signal) => {
    const { model, reasoning: thinking, stream: streamSimple } = resolve();
    // A model without image input gets none, and a short message it can't see more of stays its own line, word for word.
    const short = bytes(input.source) <= NODE;
    let images = model.input.includes('image') ? input.images : [];
    if (short && !images.length) return input.source;
    // The images go after the task, so the view stays the cached prefix its sibling compactions share; each follows its name.
    const task = (): Message => ({ role: 'user', timestamp: Date.now(), content: [
      // OpenAI joins text blocks with nothing between them, so the task starts its own paragraph after the view.
      { type: 'text', text: input.context },
      { type: 'text', text: `\n\n${input.historical ? IMPORT_GUIDANCE + '\n\n' : ''}${compaction({ ...input, images })}` },
      ...images.flatMap(({ name, image }) => [{ type: 'text' as const, text: `\n${ref(name)}` }, image])] });
    let messages: Message[] = [task()];
    const view = splitView(input.context);
    const prefix = model.api === 'anthropic-messages' && view.length > 1 ? `${model.provider}/${model.id}/${thinking ?? 'off'}\n${view.slice(0, -1).join('')}` : undefined;
    const reserved = Math.max(0, input.reservedBytes ?? 0), limit = summaryLimit(reserved);
    const tries: string[] = [];
    // The latest response, read before its error is flattened into text.
    let response: { status: number; headers: Record<string, string> } | undefined;
    const pause = (error: unknown) => providerPause(error, response);
    const ask = async () => {
      const warmed = prefix ? await gate(prefix, signal) : () => {};
      response = undefined;
      try {
        const stream = streamSimple(model, { systemPrompt: system, messages }, {
          // A shared session id is the OpenAI prompt-cache key; SSE because over a websocket Codex would chain unrelated parallel calls on one cached connection.
          sessionId: 'optchat-compactor', transport: 'sse',
          reasoning: thinking, signal, cacheRetention: 'short',
          onPayload: payload => model.api === 'anthropic-messages' ? cachePayload(payload, { end: false }) : payload,
          // pi-ai's own retries would ask again past a limit; retryTransient covers the transient errors.
          maxRetries: 0,
          ...FETCHING.has(model.api) && { fetch: async (input: string | URL | Request, init?: RequestInit) => {
            const res = await globalThis.fetch(input, init);
            if (!res.ok) response = { status: res.status, headers: Object.fromEntries(res.headers) };
            return res;
          } },
          onResponse: res => { response = res; onHeaders?.(res.headers); },
        });
        // The cache entry is usable once the model starts answering.
        for await (const event of stream) if (event.type !== 'start') { warmed(event.type !== 'error'); break; }
        return await stream.result();
      } catch (error) {
        throw signal.aborted ? error : pause(error) ?? error;
      } finally { warmed(false); }
    };
    const retryable = (reply: AssistantMessage) => hostRetryable(reply) || (reply.stopReason === 'error' && (
      Math.floor((response?.status ?? 0) / 100) === 5 || /^(?:HTTP\s+)?5\d\d\b/i.test(reply.errorMessage ?? '')));
    const answer = () => retryTransient(ask, reply => {
      onUsage(reply);
      if (reply.stopReason === 'error' && !signal.aborted) { const paused = pause(reply); if (paused) throw paused; }
    }, retryable, retryDelays, signal);
    for (let attempt = 0; attempt < 5; attempt++) {
      const reply = await answer();
      // A non-transient error might be the images (too big, too many), which every retry would send again.
      // Asked once more by name only, an unrelated error fails again below and the
      // summary is tried again later, images and all. It is not one of the 5 tries, so a fifth reply can't end the loop without it.
      if (images.length && reply.stopReason === 'error' && !retryable(reply)) { images = []; messages = [task()]; attempt--; continue; }
      // A stop reason means the model answered: a refusal or a content filter, which asking again repeats.
      // A provider's own 'error' stop (Mistral) is a failure on its side, not an answer: a plain error, tried again later.
      if (reply.stopReason === 'error' && reply.rawStopReason !== undefined && reply.rawStopReason !== 'error' && !retryable(reply))
        throw new Refused(reply.errorMessage ?? `Compactor stopped: ${reply.rawStopReason}`);
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw new Error(reply.errorMessage ?? `Compactor ${reply.stopReason}`);
      // Answered by name only, so the images were the error: a short message has nothing more to say than its names.
      if (short && !images.length) return input.source;
      // A reply cut off at the token limit, or one that calls a tool, is no summary: ask again.
      if (reply.stopReason === 'length' || reply.content.some(c => c.type === 'toolCall')) continue;
      // The compactions' view shows each line under its id+n| head, which a line can copy.
      const text = reply.content.filter(c => c.type === 'text').map(c => c.text).join('').trim().replace(/^\d+\+\d+\|\s*/, '');
      const line = reserved ? withoutImportHeads(text) : text;
      // Nor is one with no text at all, such as a reply that spends all its output thinking: ask again. 5 such replies are a refusal.
      if (!line) continue;
      tries.push(line);
      // A merge of two short lines can come back nearly as big as both, so a line must also shrink what it replaces; a line that
      // says what images show may be longer than the names it replaces.
      const size = bytes(line) + reserved;
      if (size <= accepted() && (images.length > 0 || size < bytes(input.source))) break;
      messages.push(reply);
      messages.push({ role: 'user', content: tooLong(bytes(line), cut(line, limit), limit), timestamp: Date.now() });
    }
    if (!tries.length) throw new Refused('Compactor returned no whole line in 5 tries.');
    const shortest = tries.reduce((a, b) => bytes(a) <= bytes(b) ? a : b);
    const room = Math.max(limit, accepted() - reserved);
    return reserved && bytes(shortest) > room ? cut(shortest, room) : shortest;
  };
}
