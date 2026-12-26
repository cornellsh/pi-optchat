import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, isRetryableAssistantError, type AssistantMessage } from '@earendil-works/pi-ai';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createCompressor } from '../src/core/compactor.ts';
import { ProviderPause, providerPause } from '../src/core/provider-pause.ts';
import { emptyUsage } from '../src/usage.ts';

const reply = (errorMessage: string): AssistantMessage => ({ role: 'assistant', content: [], api: 'openai-completions', provider: 'host', model: 'm',
  timestamp: Date.now(), usage: emptyUsage(), stopReason: 'error', errorMessage });
const input = (images = false) => ({ context: '<chat>\n</chat>', source: 'x'.repeat(600), part: { l: 0, i: 0 },
  images: images ? [{ name: '0123456789abcdef', image: { type: 'image' as const, data: 'iVBORw0K', mimeType: 'image/png' } }] : [] });
const near = (actual: number | undefined, expected: number) => assert.ok(actual !== undefined && Math.abs(actual - expected) < 2000, `${actual} ≈ ${expected}`);

test('limits and refused access are told apart from transient failures', () => {
  const kind = (error: unknown, response?: { status: number; headers: Record<string, string> }) => providerPause(error, response)?.kind;
  for (const text of ['429 {"type":"error","error":{"type":"rate_limit_error"}}', 'Claude accounts cooling down; no account attempted',
    'You have hit your ChatGPT usage limit (plus plan).', 'USAGE_LIMIT_REACHED']) assert.equal(kind(reply(text)), 'rate', text);
  for (const text of ['401 {"error":{"type":"authentication_error"}}', 'Permission_Error', '403 forbidden',
    '429 {"error":{"type":"enforced_spend_limit_reached"}}']) assert.equal(kind(reply(text)), 'blocked', text);
  assert.equal(kind(new Error('nope'), { status: 429, headers: {} }), 'rate');
  assert.equal(kind(Object.assign(new Error('nope'), { status: 401 })), 'blocked');
  for (const text of ['read ECONNRESET', 'socket hang up', '503 Service Unavailable', '529 {"type":"overloaded_error"}', 'request 14290 failed'])
    assert.equal(kind(reply(text)), undefined, text);
});

test('a limit resets at what the provider said: retry-after, then a rejected unified window, then its text', () => {
  const now = Date.now(), at = (s: number) => String(Math.floor(now / 1000) + s);
  const until = (headers: Record<string, string>, text = 'rate_limit_error') => providerPause(reply(text), { status: 429, headers })?.until;
  near(until({ 'retry-after': '120', 'anthropic-ratelimit-unified-reset': at(3600) }), now + 120_000);
  near(until({ 'retry-after': new Date(now + 60_000).toUTCString() }), now + 60_000);
  near(until({ 'anthropic-ratelimit-unified-5h-reset': at(600), 'anthropic-ratelimit-unified-5h-status': 'allowed',
    'anthropic-ratelimit-unified-7d-reset': at(9000), 'anthropic-ratelimit-unified-7d-status': 'rejected' }), now + 9_000_000);
  assert.equal(until({ 'anthropic-ratelimit-unified-7d-reset': at(600_000), 'anthropic-ratelimit-unified-7d-status': 'allowed' }), undefined);
  assert.equal(until({ 'anthropic-ratelimit-unified-7d-reset': at(600_000) }), undefined);
  near(until({ 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-reset': at(800), 'anthropic-ratelimit-unified-5h-reset': at(600), 'anthropic-ratelimit-unified-7d-reset': at(700) }), now + 800_000);
  near(until({}, 'You have hit your ChatGPT usage limit. Try again in ~42 min.'), now + 42 * 60_000);
  assert.equal(until({ 'retry-after': '-5', 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-reset': at(-60) }), undefined);
  assert.equal(until({}), undefined, 'an unexplained limit gets bounded backoff');
});

/** A compactor on a stub model whose replies are `errors` in turn; `undefined` answers, a function throws what it returns. */
function stubbed(errors: (string | (() => unknown) | undefined)[]) {
  const calls: boolean[] = [];
  const compress = createCompressor({ retryable: isRetryableAssistantError, retryDelays: [0, 0], model: () => ({
    model: { id: 'm', name: 'm', api: 'host-api', provider: 'host', baseUrl: 'https://invalid.local', reasoning: false,
      input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 1000 },
    stream: (model, context, options) => {
      assert.equal(options?.maxRetries, 0);
      const content = context.messages[0].content, error = errors[calls.length];
      calls.push(Array.isArray(content) && content.some(c => c.type === 'image'));
      if (typeof error === 'function') throw error();
      const stream = createAssistantMessageEventStream(), message: AssistantMessage = { ...reply(error ?? ''), api: model.api,
        content: [{ type: 'text', text: 'a line' }], ...!error && { stopReason: 'stop', errorMessage: undefined } };
      stream.push(error ? { type: 'error', reason: 'error', error: message } : { type: 'done', reason: 'stop', message }); stream.end();
      return stream;
    } }) });
  return { calls, run: (images = false) => compress(input(images), new AbortController().signal) };
}

test('a streamed limit pauses at once: no retry and no second try without the images', async () => {
  const { calls, run } = stubbed(['429 {"type":"error","error":{"type":"rate_limit_error"}}']);
  const error = await run(true).catch((e: unknown) => e);
  assert.ok(error instanceof ProviderPause && error.name === 'ProviderPause' && error.kind === 'rate');
  assert.equal(error.until, undefined);
  assert.deepEqual(calls, [true]);
});

test('a thrown refusal pauses as blocked, and transient errors are still asked again', async () => {
  const blocked = stubbed([() => Object.assign(new Error('Unauthorized'), { status: 401 })]);
  await assert.rejects(blocked.run(), (e: unknown) => e instanceof ProviderPause && e.kind === 'blocked' && e.until === undefined);
  assert.equal(blocked.calls.length, 1);
  const flaky = stubbed(['read ECONNRESET', '503 Service Unavailable', undefined]);
  assert.equal(await flaky.run(), 'a line');
  assert.equal(flaky.calls.length, 3);
});

async function anthropic(t: import('node:test').TestContext, responses: (() => Response)[]) {
  const sent: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown) => { sent.push(url); return responses[sent.length - 1](); });
  const dir = mkdtempSync(join(tmpdir(), 'optchat-pause-'));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('anthropic-pause', { baseUrl: 'https://fake.invalid', apiKey: 'synthetic', api: 'anthropic-messages',
    models: [{ id: 'claude', name: 'Fake', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 1000 }] });
  const registry = new ModelRegistry(runtime), model = registry.find('anthropic-pause', 'claude')!;
  const compress = createCompressor({ retryable: isRetryableAssistantError, retryDelays: [0, 0],
    model: () => ({ model, stream: (m, context, options) => registry.streamSimple(m, context, options) }) });
  return { sent, run: () => compress(input(), new AbortController().signal) };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

test("an Anthropic 429's headers reach the pause, with no SDK retry", async t => {
  const { sent, run } = await anthropic(t, [json(429, { type: 'error', error: { type: 'rate_limit_error', message: 'limited' } }, { 'retry-after': '300' })]);
  const error = await run().catch((e: unknown) => e);
  assert.ok(error instanceof ProviderPause && error.kind === 'rate', String(error));
  near(error.until, Date.now() + 300_000);
  assert.equal(sent.length, 1);
});

test('an Anthropic 500 is still asked again', async t => {
  const failed = json(500, { type: 'error', error: { type: 'api_error', message: 'Internal server error' } });
  const { sent, run } = await anthropic(t, [failed, failed, failed]);
  await assert.rejects(run(), (e: unknown) => !(e instanceof ProviderPause));
  assert.equal(sent.length, 3);
});
