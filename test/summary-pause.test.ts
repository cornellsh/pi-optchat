import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Memory } from '../src/memory.ts';
import type { Compression, PauseState } from '../src/core/memory.ts';
import { ProviderPause } from '../src/core/provider-pause.ts';
import { removeDir } from './support.ts';

const LONG = 'x'.repeat(600);
const flush = async () => { for (let i = 0; i < 5; i++) await setImmediate(); };

/** A memory whose compressor answers through `answer`, with an in-memory pause store for model `model.key`. */
function open(t: TestContext, answer: (call: number, input: Compression) => Promise<string>, saved?: PauseState) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const dir = mkdtempSync(join(tmpdir(), 'summary-pause-'));
  const state = { saved, calls: 0, warnings: [] as string[], model: 'a' };
  const compress = Object.assign((input: Compression) => answer(++state.calls, input), {
    pauseStore: { key: () => state.model, load: () => state.saved, save: (s?: PauseState) => { state.saved = s; } },
  });
  const memory = new Memory(dir, compress, w => state.warnings.push(w));
  t.after(async () => { t.mock.timers.reset(); await memory.close(); removeDir(dir); });
  return { memory, state };
}
const fill = (memory: Memory, n = 10) => { for (let i = 0; i < n; i++) memory.append('user', LONG); };

test('restart preserves the deadline and runs only one probe before reopening', async t => {
  const probe = Promise.withResolvers<string>();
  const { memory, state } = open(t, call => call === 1 ? probe.promise : Promise.resolve('summary'),
    { key: 'a', until: 1_001_000, delay: 30_000, message: '429' });
  fill(memory);
  await flush();
  assert.equal(state.calls, 0, 'no storm on start');
  await memory.settle(); // A coding turn goes on with placeholders.
  assert.match(memory.render(), /not summarized yet/);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(state.calls, 1, 'one probe');
  await memory.settle(); // Nor does it wait for the probe.
  probe.resolve('summary');
  await flush();
  assert.equal(state.saved, undefined, 'the pause is cleared');
  assert.ok(state.calls > 1, 'normal concurrency resumes');
});

test('a limit with a reset pauses every job until then, keeps nodes pending, and warns once', async t => {
  const { memory, state } = open(t, async call => {
    if (call <= 8) throw new ProviderPause('429 req_fixture [Claude route: account demo responded · model test]', 'rate', 1_000_000 + 3_600_000);
    return 'summary';
  });
  fill(memory);
  await flush();
  assert.equal(state.calls, 8, 'the jobs already started, and no more');
  assert.equal(state.saved?.until, 1_000_000 + 3_600_000);
  assert.equal(state.warnings.length, 1);
  assert.match(state.warnings[0], /^Summaries paused \(demo\): retry at [^\n]+\.$/);
  assert.doesNotMatch(state.warnings[0], /req_fixture/);
  assert.match(state.saved!.message, /req_fixture/);
  assert.equal(memory.pending, 10, 'nothing dropped or marked done');
  t.mock.timers.tick(3_599_000);
  await flush();
  assert.equal(state.calls, 8);
  t.mock.timers.tick(1000);
  await flush();
  assert.ok(state.calls > 9);
});

test('a limit without a reset backs off from 30s, doubling for each failed probe', async t => {
  const { memory, state } = open(t, async call => {
    if (call <= 2) throw new ProviderPause('usage limit', 'rate');
    return 'summary';
  });
  fill(memory, 1);
  await flush();
  assert.equal(state.calls, 1);
  assert.equal(state.saved?.until, 1_030_000);
  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(state.calls, 2);
  assert.equal(state.saved?.until, 1_030_000 + 60_000);
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(state.saved, undefined);
});

test('a refused login stops summaries with one warning, until the compactor model changes', async t => {
  const { memory, state } = open(t, async call => {
    if (call === 1) throw new ProviderPause('403 permission_error', 'blocked');
    return 'summary';
  });
  fill(memory);
  await flush();
  const wave = state.calls; // The parallel jobs already sent when the refusal came back.
  t.mock.timers.tick(3_600_000);
  await flush();
  assert.equal(state.calls, wave);
  assert.deepEqual(state.warnings, ['Summaries paused: check provider access or billing.']);
  assert.equal(memory.lastError, '403 permission_error');
  state.model = 'b';
  await memory.settle();
  await flush();
  assert.equal(state.saved, undefined);
  assert.ok(state.calls > wave);
});

test('parallel network failures share a notice without hiding a different error', async t => {
  const { memory, state } = open(t, async call => { throw new Error(call <= 2 ? 'ECONNRESET' : 'ETIMEDOUT'); });
  fill(memory, 4);
  await flush();
  assert.deepEqual(state.warnings.sort(), ['Summaries retrying: ECONNRESET', 'Summaries retrying: ETIMEDOUT']);
});

test('a non-limit failure keeps the per-node retry', async t => {
  const { memory, state } = open(t, async call => {
    if (call === 1) throw new Error('ECONNRESET');
    return 'summary';
  });
  fill(memory, 1);
  await flush();
  assert.equal(state.saved, undefined);
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(state.calls, 2);
});
