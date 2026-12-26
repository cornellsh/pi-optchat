import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection, createServer, type Socket } from 'node:net';
import { spawn } from 'node:child_process';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Children } from '../src/agents.ts';
import type { RunInfo } from '../src/runs.ts';
import { serveWindows } from '../src/window-bridge.ts';
import { connectWindow, type WindowEvent } from '../src/window-client.ts';
import { createProfile, profilePath, profileSocket } from '../src/profiles.ts';
import { openConnectedWindow } from '../src/connected-window.ts';
import { initTheme, type ExtensionAPI, type ExtensionContext, type Theme } from '@earendil-works/pi-coding-agent';
import { TuiMainScreen, type Component, type Terminal } from '@earendil-works/pi-tui';
import { removeDir } from './support.ts';

async function until(predicate: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Blocks the event loop like a window redrawing a big tool box on a loaded machine. */

/**
 * Just the surface serveWindows uses, so a test can stream exactly what Anthropic streams for a large `write`:
 * a tool call whose `arguments` and `partialJson` scratch buffer both hold the whole file so far.
 */
function fakeChildren() {
  const id = 'big-writer';
  const info: RunInfo = { id, task: 'write a big file', cwd: '/', model: 'test/model', thinking: 'off', parentSession: 'owner',
    started: Date.now(), depth: 1, state: 'running', connected: true, guidance: [] };
  const live = { info, streaming: undefined as AgentMessage | undefined, tools: new Map<string, { name: string; args: unknown; output?: unknown; started: number }>(),
    session: { getLastAssistantText: () => '' } };
  const messages: AgentMessage[] = [];
  const finished: string[] = [];
  const children = {
    history: { records: new Map([[id, info]]), list: () => [info] },
    async spawn() { return [id]; },
    live: (child: string) => child === id && info.state === 'running' ? live : undefined,
    retained: () => messages,
    async finish(_child: string, reason: string) { finished.push(reason); info.state = 'interrupted'; info.handoff = { reason: reason as never, delivered: true }; },
    async tell() { return 'ok'; },
  } as unknown as Children;
  const stream = (content: string) => {
    const args = { path: '/tmp/AccountTabs.tsx', content };
    live.streaming = { role: 'assistant', api: 'anthropic-messages', provider: 'anthropic', model: 'm', stopReason: 'toolUse', timestamp: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: 'thinking', thinking: 'plan '.repeat(2_000) }, { type: 'toolCall', id: 'w1', name: 'write', arguments: args, partialJson: JSON.stringify(args) } as never] };
  };
  return { id, info, live, messages, finished, children, stream };
}

async function served() {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-bp-'));
  const fake = fakeChildren();
  const close = await serveWindows(dir, fake.children, () => true, async () => {});
  return { dir, fake, async close() { await close(); removeDir(dir); } };
}

test('a slow window during a large streamed write stays connected, and the agent keeps running', async () => {
  const s = await served();
  // The window runs in its own process, as it does for real, so its slow redraws do not also slow the owner.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import {createConnection} from 'node:net';
    const socket = createConnection(process.argv[1]);
    let slow = true, buffer = '', last = 0;
    process.stdin.on('data', () => { slow = false; });
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify({kind:'request',id:1,action:'start',text:'write a big file',cwd:process.argv[2]})+'\\n'));
    socket.on('data', text => {
      buffer += text; let i;
      while ((i = buffer.indexOf('\\n')) >= 0) {
        const frame = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
        if (frame.name !== 'status') continue;
        const call = frame.live?.streaming?.content?.find(p => p.type === 'toolCall');
        if (call) { last = call.arguments.content.length; process.stdout.write('LEN ' + last + '\\n'); }
        if (slow) { const end = Date.now() + 250; while (Date.now() < end); }
      }
    });
    socket.on('close', () => { process.stdout.write('LOST\\n'); process.exit(0); });
  `, profileSocket(s.dir, 'windows'), s.dir], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout!.setEncoding('utf8'); child.stdout!.on('data', (text: string) => { out += text; });
  try {
    await until(() => !!s.fake.info && s.fake.live.info.state === 'running' && out.length >= 0 && s.fake.children.live(s.fake.id) !== undefined);
    await sleep(300);
    // About 2 minutes of a large file write, compressed: the file grows while the window falls behind.
    let content = '';
    for (let i = 0; i < 400 && !out.includes('LOST'); i++) { content += `const line${i} = ${'"x"'.repeat(300)};\n`; s.fake.stream(content); await sleep(20); }
    assert.equal(out.includes('LOST'), false, 'the window was disconnected while it was slow');
    assert.deepEqual(s.fake.finished, [], 'the agent was ended because its window was slow');
    // Once the window catches up it sees the newest state, not a stale one.
    child.stdin!.write('fast\n');
    const shown = Math.min(content.length, 50_000);
    await until(() => out.split('\n').some(line => line.startsWith('LEN ') && Number(line.slice(4)) >= shown), 20_000);
  } finally { child.kill('SIGKILL'); await s.close(); }
});

test('status frames never carry the partialJson scratch buffer, and long tool arguments are cut for display', async () => {
  const s = await served();
  const statuses: WindowEvent[] = [];
  const client = await connectWindow(s.dir, event => { if (event.name === 'status') statuses.push(event); }, () => {});
  try {
    await client.request('start', 'write a big file', s.dir);
    s.fake.stream('y'.repeat(300_000));
    s.fake.live.tools.set('t1', { name: 'write', args: { path: '/a', content: 'z'.repeat(300_000) }, started: Date.now() });
    await until(() => statuses.some(e => e.live?.tools.length));
    const live = statuses.findLast(e => e.live?.tools.length)!.live!;
    const call = live.streaming?.role === 'assistant' ? live.streaming.content.find(p => p.type === 'toolCall') : undefined;
    assert.ok(call && call.type === 'toolCall');
    assert.equal('partialJson' in call, false);
    const content = (call.arguments as { content: string }).content;
    assert.ok(content.length < 60_000 && content.startsWith('yyy') && content.includes('Display shortened'));
    assert.equal((call.arguments as { path: string }).path, '/tmp/AccountTabs.tsx', 'short arguments are kept whole');
    assert.ok(JSON.stringify(live).length < 200_000, `status is ${JSON.stringify(live).length} chars`);
    // The owner's own state is untouched: only the display copy is cut.
    const owner = s.fake.live.streaming!;
    assert.ok(owner.role === 'assistant' && 'partialJson' in owner.content[1]);
  } finally { client.close(); await s.close(); }
});

test('a window that stops reading (Ctrl+Z, a hung terminal) does not end the agent; it catches up when it resumes', async () => {
  const s = await served();
  // A raw socket that connects, starts, then stops reading, as a suspended process would.
  const socket = createConnection(profileSocket(s.dir, 'windows'));
  await new Promise<void>(resolve => socket.once('connect', () => resolve()));
  let received = '';
  socket.setEncoding('utf8');
  socket.on('data', (text: string) => { received += text; });
  socket.write(JSON.stringify({ kind: 'request', id: 1, action: 'start', text: 'write a big file', cwd: s.dir }) + '\n');
  try {
    await until(() => received.includes('"started"'));
    // Parallel tool calls with big arguments make each status frame ~300 KB, so minutes of a stopped window fit in 3 s.
    for (let i = 0; i < 6; i++) s.fake.live.tools.set(`t${i}`, { name: 'write', args: { path: `/f${i}`, content: String(i).repeat(45_000) }, started: Date.now() });
    socket.pause();
    let content = '';
    for (let i = 0; i < 200; i++) { content = `${i} ${'q'.repeat(40_000)}`; s.fake.stream(content); await sleep(15); }
    assert.equal(socket.destroyed, false);
    assert.deepEqual(s.fake.finished, []);
    received = '';
    socket.resume();
    s.fake.stream(`LAST${content}`); // the front: the display copy is cut at 50,000 characters
    await until(() => received.includes('"status"') && received.includes('LAST'));
  } finally { socket.destroy(); await until(() => s.fake.finished.length > 0); await s.close(); }
  // Closing the window is still how a user ends it.
  assert.deepEqual(s.fake.finished, ['disconnected']);
});

test('an error while the window handles an event is reported, and does not drop the connection', async () => {
  const s = await served();
  let lost = false, thrown = 0;
  const errors: string[] = [];
  const client = await connectWindow(s.dir, event => {
    if (event.name === 'status' && thrown++ < 3) throw new Error('renderer exploded');
  }, () => { lost = true; }, undefined, error => errors.push(error.message));
  try {
    await client.request('start', 'write a big file', s.dir);
    s.fake.stream('a'); await sleep(200); s.fake.stream('ab'); await sleep(200); s.fake.stream('abc'); await sleep(300);
    assert.equal(lost, false);
    assert.ok(errors.some(e => e.includes('renderer exploded')), errors.join('\n'));
    assert.deepEqual(s.fake.finished, []);
    await client.request('say', 'still here?');
  } finally { client.close(); await s.close(); }
});

test('an unknown frame from a newer owner is skipped, not treated as a dead connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-bp-'));
  const sockets: Socket[] = [];
  const server = createServer(socket => {
    sockets.push(socket);
    socket.setEncoding('utf8');
    socket.on('data', (text: string) => {
      for (const line of text.split('\n').filter(Boolean)) {
        const frame = JSON.parse(line);
        socket.write(JSON.stringify({ kind: 'event', name: 'telemetry', text: 'from the future' }) + '\n');
        socket.write('{not json\n');
        socket.write(JSON.stringify({ kind: 'reply', id: frame.id, text: 'fine' }) + '\n');
      }
    });
  });
  await new Promise<void>(resolve => server.listen(profileSocket(dir, 'windows'), () => resolve()));
  let lost = false;
  const errors: string[] = [];
  const client = await connectWindow(dir, () => {}, () => { lost = true; }, undefined, error => errors.push(error.message));
  try {
    assert.equal(await client.request('list-agents'), 'fine');
    assert.equal(lost, false);
    assert.equal(errors.length, 2, errors.join('\n'));
  } finally { client.close(); for (const s of sockets) s.destroy(); await new Promise(resolve => server.close(resolve)); removeDir(dir); }
});

test('an owner that is slow to answer one request fails that request, and keeps the conversation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-bp-'));
  const sockets: Socket[] = [];
  const server = createServer(socket => {
    sockets.push(socket);
    socket.setEncoding('utf8');
    socket.on('data', (text: string) => {
      for (const line of text.split('\n').filter(Boolean)) {
        const frame = JSON.parse(line);
        // The first request is answered late; the next one on time.
        setTimeout(() => socket.write(JSON.stringify({ kind: 'reply', id: frame.id, text: `reply ${frame.id}` }) + '\n'), frame.id === 0 ? 300 : 0);
      }
    });
  });
  await new Promise<void>(resolve => server.listen(profileSocket(dir, 'windows'), () => resolve()));
  let lost = false;
  const client = await connectWindow(dir, () => {}, () => { lost = true; });
  try {
    await assert.rejects(client.request('say', 'one', undefined, { timeout: 100 }), /no answer within/);
    await sleep(400); // the late reply arrives and is ignored
    assert.equal(lost, false);
    assert.equal(await client.request('say', 'two'), 'reply 1');
  } finally { client.close(); for (const s of sockets) s.destroy(); await new Promise(resolve => server.close(resolve)); removeDir(dir); }
});

test('an invalid request gets an error reply instead of ending the conversation it came from', async () => {
  const s = await served();
  const socket = createConnection(profileSocket(s.dir, 'windows'));
  await new Promise<void>(resolve => socket.once('connect', () => resolve()));
  let received = '';
  socket.setEncoding('utf8');
  socket.on('data', (text: string) => { received += text; });
  try {
    socket.write(JSON.stringify({ kind: 'request', id: 1, action: 'start', text: 'write a big file', cwd: s.dir }) + '\n');
    await until(() => received.includes('"started"'));
    socket.write(JSON.stringify({ kind: 'request', id: 2, action: 'teleport' }) + '\n');
    await until(() => received.includes('"id":2'));
    assert.match(received, /"id":2,"error":"Unsupported window request.*teleport/);
    assert.equal(socket.destroyed, false);
    assert.deepEqual(s.fake.finished, []);
  } finally { socket.destroy(); await s.close(); }
});

initTheme('dark', false);
class OffscreenTerminal implements Terminal {
  start() {} stop() {} async drainInput() {} write() {}
  get columns() { return 100; } get rows() { return 30; } get kittyProtocolActive() { return false; }
  moveBy() {} hideCursor() {} showCursor() {} clearLine() {} clearFromCursor() {} clearScreen() {} setTitle() {} setProgress() {} setProgramStatus() {}
}
const plain = (lines: readonly string[]) => lines.join('\n').replace(/\x1b\[[0-9;:]*[A-Za-z]|\x1b[\]_][^\x07\x1b]*(\x07|\x1b\\)/g, '');

test('a window that receives a burst of status frames draws once, the newest, and a drawing error is a notice, not a disconnect', async () => {
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = mkdtempSync(join(tmpdir(), 'optchat-bp-home-'));
  createProfile('burst');
  const sockets: Socket[] = [];
  const status = (i: number) => ({ kind: 'event', name: 'status', text: `running ${i}`, live: { state: 'waiting', agents: 0, model: 'test/model', tools: [], // waiting on the user: no spinner redraws to count
    streaming: { role: 'assistant', content: [{ type: 'text', text: `FRAME_${i}` }], api: 'x', provider: 'x', model: 'x', stopReason: 'stop', timestamp: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } } });
  // An owner that answers `start`, then delivers 50 status frames in one write, as a window catching up after a stall reads them.
  const server = createServer(socket => {
    sockets.push(socket); socket.setEncoding('utf8');
    socket.on('data', (text: string) => {
      for (const line of text.split('\n').filter(Boolean)) {
        const frame = JSON.parse(line);
        socket.write(JSON.stringify({ kind: 'event', name: 'started', text: 'agent-1' }) + '\n' + JSON.stringify({ kind: 'reply', id: frame.id }) + '\n');
        if (frame.action === 'start') setTimeout(() => socket.write(Array.from({ length: 50 }, (_, i) => JSON.stringify(status(i))).join('\n') + '\n'), 200);
      }
    });
  });
  await new Promise<void>(resolve => server.listen(profileSocket(profilePath('burst'), 'windows'), () => resolve()));
  const tui = new TuiMainScreen(new OffscreenTerminal());
  let renders = 0, failOnce = false;
  tui.requestRender = () => { renders++; if (failOnce) { failOnce = false; throw new Error('terminal went away'); } };
  const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
  let widget: (Component & { dispose?(): void }) | undefined, lost = false;
  const notices: string[] = [];
  const pi = { sendMessage() {} } as unknown as ExtensionAPI;
  const ctx = { cwd: '/', shutdown() {}, ui: { onTerminalInput: () => () => {}, setStatus: (_key: string, text?: string) => { if (text?.includes('disconnected')) lost = true; },
    notify: (text: string) => { notices.push(text); }, setWorkingMessage() {}, setTitle() {},
    setWidget: (_key: string, factory?: (tui: TuiMainScreen, theme: Theme) => Component) => { widget?.dispose?.(); widget = factory?.(tui, theme); failOnce = !!widget; } } } as unknown as ExtensionContext;
  const window = await openConnectedWindow(pi, ctx, 'burst');
  try {
    await window.submit('go');
    await until(() => !!widget && plain(widget.render(100)).includes('FRAME_49'));
    const afterBurst = renders;
    await sleep(300);
    // Each draw asks for two renders (the message line and the body); fifty frames drawn one by one would ask for 100.
    // A loaded machine may split the burst over a few reads, each drawn once, so this allows a few draws, not one.
    assert.ok(renders <= 20, `${renders} render requests for 50 frames`);
    assert.equal(renders, afterBurst, 'nothing left queued to draw');
    assert.ok(notices.some(n => n.includes('Could not draw the live turn: terminal went away')), notices.join('\n'));
    assert.equal(lost, false);
  } finally {
    window.close(); widget?.dispose?.(); for (const s of sockets) s.destroy(); await new Promise(resolve => server.close(resolve));
    removeDir(process.env.OPTCHAT_HOME!);
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
  }
});
