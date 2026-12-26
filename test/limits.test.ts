import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children } from '../src/agents.ts';
import { createCompressor } from '../src/compactor.ts';
import { createHandoffSummarizer } from '../src/handoff.ts';
import { readLimits } from '../src/files.ts';
import { limitsFrom, noteLimits, noteRefusal } from '../src/limits.ts';
import { Memory } from '../src/memory.ts';
import { emptyUsage } from '../src/usage.ts';

// Children load installed extensions from Pi's agent dir; keep tests away from the user's real one.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'optchat-agent-'));

/** The headers of a real answer of Anthropic's to a subscription's login through Pi 1.5.2, without the ones that say nothing here. */
const HEADERS = {
  'anthropic-ratelimit-unified-5h-reset': '1794846600', 'anthropic-ratelimit-unified-5h-status': 'rejected', 'anthropic-ratelimit-unified-5h-utilization': '1.01',
  'anthropic-ratelimit-unified-7d-reset': '1795147200', 'anthropic-ratelimit-unified-7d-status': 'allowed', 'anthropic-ratelimit-unified-7d-utilization': '0.4',
  'anthropic-ratelimit-unified-overage-in-use': 'true', 'anthropic-ratelimit-unified-overage-status': 'allowed', 'anthropic-ratelimit-unified-overage-utilization': '0.0',
  'anthropic-ratelimit-unified-representative-claim': 'five_hour', 'anthropic-ratelimit-unified-reset': '1794846600', 'anthropic-ratelimit-unified-status': 'rejected',
  'content-type': 'text/event-stream', 'request-id': 'req_1',
};
const NOW = Date.UTC(2026, 10, 16, 13, 12, 51), AT = '2026-11-16T13:12:51.000Z';
const SAVED = { at: AT, overage: true, limits: [
  { window: '5h', used: 1.01, resets: '2026-11-16T16:30:00.000Z', reached: true },
  { window: '7d', used: 0.4, resets: '2026-11-20T04:00:00.000Z', reached: false },
] };
const RATE_LIMITED = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}';

test('a subscription\'s limits are read from an answer\'s headers, saved whole, and read back by an app; other headers save nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-limits-'));
  assert.equal(readLimits(dir), undefined, 'none yet');
  // An API key's answer, and another provider's, name no limits.
  noteLimits(dir, { 'content-type': 'text/event-stream', 'anthropic-ratelimit-requests-remaining': '49', 'x-ratelimit-remaining-tokens': '1000' }, NOW);
  assert.deepEqual(readdirSync(dir), []);
  noteLimits(dir, HEADERS, NOW);
  assert.deepEqual(readLimits(dir), SAVED);
  assert.deepEqual(readdirSync(dir), ['limits.json'], 'reading writes nothing, and no temporary file is left');
  // A window the provider did not count, or counted in words, is left out; the other stays.
  const { 'anthropic-ratelimit-unified-7d-reset': _, ...partial } = HEADERS;
  assert.deepEqual(limitsFrom({ ...partial, 'anthropic-ratelimit-unified-overage-in-use': 'false' }, NOW), { at: AT, overage: false, limits: [SAVED.limits[0]] });
  assert.equal(limitsFrom({ ...HEADERS, 'anthropic-ratelimit-unified-5h-utilization': 'high', 'anthropic-ratelimit-unified-7d-utilization': '' }, NOW), undefined);
  // What is not a snapshot is none: an app shows "no data yet", not an error.
  for (const text of ['', '{"at":"2026', JSON.stringify({ ...SAVED, limits: [{ ...SAVED.limits[0], window: '1h' }] }), JSON.stringify({ ...SAVED, at: 'yesterday' })]) {
    writeFileSync(join(dir, 'limits.json'), text);
    assert.equal(readLimits(dir), undefined, text);
  }
});

test('an account on a monthly spend cap (overage-only headers, or alongside 5h/7d) keeps limits.json up to date', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-limits-overage-'));
  const overageHeaders = {
    'anthropic-ratelimit-unified-overage-in-use': 'true',
    'anthropic-ratelimit-unified-overage-reset': '1798761600',
    'anthropic-ratelimit-unified-overage-status': 'allowed',
    'anthropic-ratelimit-unified-overage-utilization': '0.06',
    'anthropic-ratelimit-unified-representative-claim': 'overage',
    'anthropic-ratelimit-unified-reset': '1798761600',
    'anthropic-ratelimit-unified-status': 'allowed',
  };
  const overageLimit = { window: 'overage' as const, used: 0.06, resets: '2027-01-01T00:00:00.000Z', reached: false };
  noteLimits(dir, overageHeaders, NOW);
  assert.deepEqual(readLimits(dir), { at: AT, overage: true, limits: [overageLimit] });

  // When Anthropic sends overage with a reset timestamp alongside 5h and 7d, all three windows are recorded.
  assert.deepEqual(
    limitsFrom({ ...HEADERS, 'anthropic-ratelimit-unified-overage-reset': '1798761600', 'anthropic-ratelimit-unified-overage-utilization': '0.25', 'anthropic-ratelimit-unified-overage-status': 'rejected' }, NOW),
    { at: AT, overage: true, limits: [...SAVED.limits, { window: 'overage', used: 0.25, resets: '2027-01-01T00:00:00.000Z', reached: true }] },
  );
});

test('a request the provider turns away for a rate limit is noted with the windows as they were, and the next good answer clears it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-limits-'));
  noteRefusal(dir, '500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}', NOW);
  noteRefusal(dir, undefined, NOW);
  // Nor is a rate limit with no limits saved: an API key's, which no later answer would clear.
  noteRefusal(dir, RATE_LIMITED, NOW);
  assert.equal(existsSync(join(dir, 'limits.json')), false, 'another error is not a refusal, and nothing is noted where no limits are saved');
  noteLimits(dir, HEADERS, NOW);
  noteRefusal(dir, RATE_LIMITED, NOW + 60_000);
  assert.deepEqual(readLimits(dir), { ...SAVED, refused: '2026-11-16T13:13:51.000Z' });
  noteLimits(dir, HEADERS, NOW + 120_000);
  assert.deepEqual(readLimits(dir), { ...SAVED, at: '2026-11-16T13:14:51.000Z' });
});

/** A provider whose answers come with HEADERS, as Pi's own providers hand them over, and end in `error` when one is given. */
async function provider(dir: string, error?: string, id = 'optchat-test') {
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider(id, {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'anthropic-messages',
    models: [{ id: 'model', name: 'Synthetic', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 1000 }],
    streamSimple(model, _context, options) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        stopReason: error ? 'error' : 'stop', ...error && { errorMessage: error }, usage: emptyUsage() };
      void (async () => {
        if (error) stream.push({ type: 'error', reason: 'error', error: message });
        else { await options?.onResponse?.({ status: 200, headers: HEADERS }, model); stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: 'stop', message }); }
        stream.end();
      })();
      return stream;
    },
  });
  return runtime;
}
const choice = () => ({ provider: 'optchat-test', model: 'model', thinking: 'off' as const });

/** What `ask` leaves in a profile's folder: with answers that come with HEADERS, and then, on those limits, with ones that are refused. */
async function saves(ask: (registry: ModelRegistry, dir: string, runtime: ModelRuntime) => Promise<unknown>) {
  const asked = async (dir: string, error?: string) => { const runtime = await provider(dir, error); return ask(new ModelRegistry(runtime), dir, runtime); };
  const dir = mkdtempSync(join(tmpdir(), 'optchat-limits-'));
  await asked(dir);
  const { at, ...counted } = readLimits(dir) ?? {};
  assert.deepEqual(counted, { limits: SAVED.limits, overage: true });
  await asked(dir, RATE_LIMITED).catch(() => {});
  const noted = readLimits(dir);
  assert.deepEqual({ ...noted, refused: undefined }, { at, ...counted, refused: undefined }, 'the windows are as they were');
  assert.ok(noted?.refused, 'the refusal is noted');
}

test('the compactor\'s answers keep the limits too, for the chat\'s summaries and an import\'s alike', () =>
  saves((registry, dir) => createCompressor(registry, choice, { limits: dir, retryDelays: [] })({ context: '<chat>\n0+1|user: a line\n</chat>', source: 'x'.repeat(700), part: { l: 0, i: 0 }, images: [] }, new AbortController().signal)));

test('so do the answers that summarize a connected window\'s handoff', () =>
  saves((registry, dir) => createHandoffSummarizer(registry, choice, () => {}, [], dir)({ id: 'a1', task: 'Task', cwd: dir, model: 'optchat-test/model', thinking: 'off', parentSession: 'main', started: 0, depth: 1, state: 'completed', guidance: [] }, [])));

test('and a subagent\'s, which runs in a session of its own without pi-optchat', () =>
  saves(async (registry, dir, runtime) => {
    const refused = !!readLimits(dir);
    const children = new Children(new Memory(dir, async input => input.source.slice(0, 100), () => {}), registry, choice, () => '', async () => {}, () => {}, dir,
      { limits: dir, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
    try {
      await children.spawn([{ task: 'anything' }], dir);
      // Pi asks again after a rate limit, so the child is still at work when its first refusal is in.
      const deadline = Date.now() + 10_000;
      while (refused ? !readLimits(dir)?.refused : !readLimits(dir) || children.active) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
    } finally { await children.close(); }
  }));

test('the compactor pause is kept for its model only, beside limits.json, and never inherits an unattributed reset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-pause-'));
  let selected = { provider: 'anthropic', model: 'claude', thinking: 'off' as const };
  const registry = new ModelRegistry(await provider(dir));
  const compress = createCompressor(registry, () => selected, { limits: dir });
  const store = compress.pauseStore!, file = join(dir, 'compactor-pause.json');
  assert.equal(store.key(), '["anthropic","claude"]');
  assert.equal(store.load(), undefined, 'none yet');
  const pause = { key: store.key(), until: NOW + 60_000, delay: 60_000, message: 'limit' };
  store.save(pause);
  assert.deepEqual(store.load(), pause);
  assert.equal(readLimits(dir), undefined, 'limits.json is not touched');
  store.save({ ...pause, until: null });
  assert.equal(store.load()?.until, null, 'a blocked pause has no end');
  selected = { ...selected, model: 'other' };
  assert.equal(store.load(), undefined);
  assert.equal(existsSync(file), false, 'another model\'s pause is removed');
  for (const text of ['{', JSON.stringify({ ...pause, key: store.key(), delay: 'soon' })]) {
    writeFileSync(file, text);
    assert.equal(store.load(), undefined, text);
    assert.equal(existsSync(file), false, text);
  }
  store.save({ ...pause, key: store.key() });
  store.save(undefined);
  assert.equal(existsSync(file), false, 'clearing removes it');

  // A different Claude model/account using this profile can have written the week's exhausted bucket.
  noteLimits(dir, { 'anthropic-ratelimit-unified-7d-status': 'rejected', 'anthropic-ratelimit-unified-7d-utilization': '1',
    'anthropic-ratelimit-unified-7d-reset': String(Math.floor(Date.now() / 1000) + 600_000) });
  assert.equal(readLimits(dir)?.limits[0].reached, true);
  selected.model = 'model';
  const failing = createCompressor(new ModelRegistry(await provider(dir, RATE_LIMITED, 'anthropic')), () => selected, { limits: dir });
  await assert.rejects(failing({ source: 'x'.repeat(600), context: '', part: { l: 0, i: 0 }, images: [] }, new AbortController().signal),
    { name: 'ProviderPause', kind: 'rate', until: undefined });
  assert.equal(createCompressor(registry, () => selected).pauseStore, undefined, 'no profile folder, nothing saved');
});
