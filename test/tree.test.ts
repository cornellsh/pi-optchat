import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext, type SessionEntry } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { Memory, readMemory } from '../src/memory.ts';
import type { Compressor } from '../src/core/memory.ts';
import { createProfile, loadConfig, memoryDirectory, profilePath, saveConfig } from '../src/profiles.ts';
import { rewind } from '../src/rewind.ts';
import { record } from '../src/core/cache.ts';
import { reportReceipt } from '../src/pending-reports.ts';
import { DUPLICATE_REPORT, logMessage, REPORT_TYPE, RUN_BOUNDARY, textContent } from '../src/transcript.ts';
import { BRANCH_SUMMARY, branchLines, planTree } from '../src/tree.ts';
import { COMPACT } from '../src/core/prompts.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

const summarize: Compressor = async ({ part }) => `summary ${part.l}:${part.i}`;
const temp = () => mkdtempSync(join(tmpdir(), 'optchat-tree-test-'));
const T0 = Date.parse('2026-06-01T00:00:00.000Z');
let ids = 0;
const base = (time: number) => ({ id: `e${ids++}`, parentId: null, timestamp: new Date(time).toISOString() });
const mark = (state: 'start' | 'end', time: number) => ({ ...base(time), type: 'custom', customType: RUN_BOUNDARY, data: { state } }) as SessionEntry;
const typed = (text: string, time: number) => ({ ...base(time), type: 'message', message: { role: 'user', content: text, timestamp: time } }) as SessionEntry;
const reply = (text: string, time: number, calls: string[] = []) => ({ ...base(time), type: 'message', message: { role: 'assistant', timestamp: time, stopReason: calls.length ? 'toolUse' : 'stop',
  content: [{ type: 'text', text }, ...calls.map(name => ({ type: 'toolCall', id: name, name, arguments: { path: name } }))] } }) as SessionEntry;
const echo = (name: string, text: string, time: number) => ({ ...base(time), type: 'message',
  message: { role: 'toolResult', toolCallId: name, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: time } }) as SessionEntry;
const shown = (customType: string, content: string, time: number, display = true) => ({ ...base(time), type: 'custom_message', customType, content, display }) as SessionEntry;
/** A run of the session: its start mark, the typed input, a reply with one tool call, the result, the last reply, its end mark.
 * Memory logs it as five lines: user, talk, tool, echo, talk. */
const exchange = (text: string, time: number) => [mark('start', time), typed(text, time + 1), reply(`reading for ${text}`, time + 2, ['read']), echo('read', `file for ${text}`, time + 3), reply(`done ${text}`, time + 4), mark('end', time + 5)];
/** Logs a branch's messages as `message_end` does; `made`: how long before the session took a custom message it was made. */
function log(memory: Memory, branch: readonly SessionEntry[], made = 5000) {
  for (const entry of branch) {
    if (entry.type === 'message') logMessage(memory, entry.message);
    else if (entry.type === 'custom_message' && entry.display && entry.content !== DUPLICATE_REPORT) {
      const report = entry.customType === REPORT_TYPE, text = textContent(entry.content);
      logMessage(memory, { role: 'user', content: report ? text : `[${entry.customType}] ${text}`, timestamp: Date.parse(entry.timestamp) - made }, report ? reportReceipt({ text, id: record(entry.details) && typeof entry.details.id === 'string' ? entry.details.id : undefined }) : undefined);
    }
  }
}
const texts = (memory: Memory) => memory.entries().map(entry => `${entry.kind}|${entry.text}`);

test('going back to a typed message cuts memory there, and going forward again logs the branch back', async () => {
  const dir = temp(); let memory: Memory | undefined, next: Memory | undefined;
  try {
    const one = exchange('one', T0), two = exchange('two', T0 + 100), three = exchange('three', T0 + 200), old = [...one, ...two, ...three];
    memory = new Memory(dir, summarize); memory.append('user', 'from an earlier session', '2026-05-01T00:00:00.000Z');
    log(memory, old);
    const before = texts(memory);
    // Pi's leaf after picking the typed "two": its parent, the first run's end mark.
    const plan = planTree(memory, old, one);
    assert.deepEqual({ cut: plan.cut, removed: plan.removed, stray: plan.stray, missing: plan.missing, gained: plan.gained }, { cut: 6, removed: 10, stray: 0, missing: false, gained: [] });
    assert.equal(memory.text(plan.cut), 'two');
    await memory.settle(undefined, 'tree'); await memory.close();
    rewind(dir, memory, plan.cut);
    next = new Memory(memoryDirectory(dir), summarize);
    assert.deepEqual(texts(next), before.slice(0, 6));

    // The user retypes on the new branch, then goes back to the old leaf in /tree: its own lines leave, the old branch's return.
    const retyped = exchange('two, reworded', T0 + 300), branch = [...one, ...retyped];
    log(next, retyped);
    const back = planTree(next, branch, old);
    assert.deepEqual({ cut: back.cut, removed: back.removed, stray: back.stray }, { cut: 6, removed: 5, stray: 0 });
    assert.deepEqual(back.gained.map(line => `${line.kind}|${line.text}`), before.slice(6));
    assert.deepEqual(back.gained.map(line => line.date), memory.entries().slice(6).map(entry => entry.date), 'a line that returns keeps the date it was first logged with');
  } finally { await memory?.close(); await next?.close(); removeDir(dir); }
});

test('reports, other extensions\' messages and Pi\'s branch summaries are lines; hidden and duplicate ones are not', async () => {
  const dir = temp(); let memory: Memory | undefined;
  try {
    const head = exchange('one', T0);
    const tail = [mark('start', T0 + 100), shown(REPORT_TYPE, '[a1b2c3d4] done', T0 + 101), shown('session-mail', 'ping', T0 + 102), shown('hidden-context', 'each turn', T0 + 103, false),
      shown(REPORT_TYPE, DUPLICATE_REPORT, T0 + 104, false), reply('noted', T0 + 105), mark('end', T0 + 106)];
    assert.deepEqual(branchLines(tail).map(line => `${line.kind}|${line.text}`), ['work|[a1b2c3d4] done', 'user|[session-mail] ping', 'talk|noted']);
    // The run was started by a hidden custom message: as its input it is part of the chat.
    assert.deepEqual(branchLines([mark('start', T0), shown('wake', 'go on', T0 + 1, false), shown('hidden-context', 'each turn', T0 + 2, false)]).map(line => line.text), ['[wake] go on']);
    memory = new Memory(dir, summarize);
    log(memory, [...head, ...tail]);
    // Memory dated the custom messages five seconds before the session took them: the report is found by its receipt, the other by its text.
    const plan = planTree(memory, [...head, ...tail], head);
    assert.deepEqual({ cut: plan.cut, removed: plan.removed, stray: plan.stray }, { cut: 5, removed: 3, stray: 0 });
    const summary = { ...base(T0 + 200), type: 'branch_summary', fromId: 'e0', summary: 'The user tried a report.' } as SessionEntry;
    assert.deepEqual(planTree(memory, [...head, ...tail], [...head, summary]).gained.map(line => `${line.kind}|${line.text}|${line.date}`),
      [`user|${BRANCH_SUMMARY}The user tried a report.|${new Date(T0 + 200).toISOString()}`]);
  } finally { await memory?.close(); removeDir(dir); }
});

test('messages of another session past the cut are counted as stray, and a branch memory never logged changes nothing', async () => {
  const dir = temp(); let memory: Memory | undefined;
  try {
    const one = exchange('one', T0), two = exchange('two', T0 + 100), other = exchange('another session', T0 + 200), three = exchange('three', T0 + 300);
    memory = new Memory(dir, summarize);
    // The session was resumed after another one ran on the profile.
    log(memory, [...one, ...two]); log(memory, other); log(memory, three);
    const branch = [...one, ...two, ...three];
    assert.deepEqual((({ cut, removed, stray }) => ({ cut, removed, stray }))(planTree(memory, branch, [...one, ...two])), { cut: 15, removed: 5, stray: 0 }, 'leaving only what came after the other session takes nothing of it');
    assert.deepEqual((({ cut, removed, stray }) => ({ cut, removed, stray }))(planTree(memory, branch, one)), { cut: 5, removed: 15, stray: 5 }, 'cutting before it takes its five messages too');
    const never = exchange('never logged', T0 + 400);
    assert.deepEqual((({ cut, removed, missing }) => ({ cut, removed, missing }))(planTree(memory, [...one, ...never], one)), { cut: 20, removed: 0, missing: true });
    // Imported history is no session's message, even when it reads the same.
    memory.append('user', 'never logged', new Date(T0 + 401).toISOString(), undefined, { source: 'claude', conversation: 'c', message: 'm', title: 't' });
    assert.equal(planTree(memory, [...one, ...never], one).removed, 0);
    // Moving between entries that log nothing changes nothing.
    assert.deepEqual((({ removed, gained, missing }) => ({ removed, gained, missing }))(planTree(memory, [...branch, mark('start', T0 + 500)], branch)), { removed: 0, gained: [], missing: false });
  } finally { await memory?.close(); removeDir(dir); }
});

test('two tool results alike in one millisecond each take their own entry', async () => {
  const dir = temp(); let memory: Memory | undefined;
  try {
    const head = exchange('one', T0);
    const tail = [mark('start', T0 + 100), typed('two', T0 + 101), reply('both', T0 + 102, ['read', 'read']), echo('read', 'same', T0 + 103), echo('read', 'same', T0 + 103), reply('done', T0 + 104)];
    memory = new Memory(dir, summarize);
    log(memory, [...head, ...tail]);
    assert.deepEqual((({ cut, removed, stray }) => ({ cut, removed, stray }))(planTree(memory, [...head, ...tail], head)), { cut: 5, removed: 7, stray: 0 });
  } finally { await memory?.close(); removeDir(dir); }
});

const until = async (predicate: () => boolean, what: string) => {
  for (let i = 0; i < 500 && !predicate(); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(predicate(), what);
};

test('Pi tree navigation takes memory with it: the next request no longer carries the branch that was left', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-tree-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'home');
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const profile = profilePath('fixture'), fixture = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
    saveConfig(profile, { ...loadConfig(profile), compactor: fixture, subagent: fixture });
    mkdirSync(join(dir, 'owner'), { recursive: true });
    const requests: string[] = [];
    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
      streamSimple(model, context) {
        const compression = context.messages.some(m => m.role === 'system' && m.content === COMPACT);
        const all = context.messages.map(m => textContent('content' in m ? m.content : '')).join('\n'), last = context.messages.at(-1);
        if (!compression) requests.push(all);
        const asked = textContent(last && 'content' in last ? last.content : '').split('\n').at(-1);
        const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: compression ? 'Summary.' : `answer to ${asked}` }],
          timestamp: Date.now(), stopReason: 'stop', api: model.api, provider: model.provider, model: model.id, usage: emptyUsage() };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'done', reason: 'stop', message }); stream.end();
        return stream;
      },
    });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: join(dir, 'owner'), agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.create(join(dir, 'owner'), join(dir, 'sessions'));
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    ({ session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'),
      resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom', 'date'] }));
    const notes: string[] = [], confirms: string[] = [];
    let answer = true;
    const ui: Partial<ExtensionUIContext> = { notify: text => { notes.push(text); }, confirm: async title => { confirms.push(title); return answer; } };
    await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), ...ui }, mode: 'tui' });
    const stored = async () => { const memory = await readMemory(memoryDirectory(profile)); return memory.entries().map(entry => `${entry.kind}|${entry.text}`); };
    const typedEntry = (text: string) => manager.getEntries().find(entry => entry.type === 'message' && entry.message.role === 'user' && textContent(entry.message.content) === text)!.id;

    await session.prompt('alpha'); await session.prompt('SECRET-BETA'); await session.prompt('gamma');
    const full = ['user|alpha', 'talk|answer to alpha', 'user|SECRET-BETA', 'talk|answer to SECRET-BETA', 'user|gamma', 'talk|answer to gamma'];
    await until(() => notes.length > 0, 'the profile opened');
    assert.deepEqual(await stored(), full);
    const oldLeaf = manager.getLeafId()!, generations = () => readdirSync(profile).includes('memories') ? readdirSync(join(profile, 'memories')).length : 0;

    // Esc Esc, pick the typed SECRET-BETA, no summary.
    notes.length = 0;
    const result = await session.navigateTree(typedEntry('SECRET-BETA'), { summarize: false });
    assert.equal(result.cancelled, false); assert.equal(result.editorText, 'SECRET-BETA');
    assert.deepEqual(await stored(), full.slice(0, 2));
    assert.equal(generations(), 1, 'the memory as it was stays on disk beside the new generation');
    assert.deepEqual(notes, ['OptChat followed the tree: 4 messages left fixture\'s memory (2 now). Their branch stays in /tree: go back to it to restore them.']);
    assert.deepEqual(confirms, [], 'only the left branch\'s own messages go, so nothing is asked');

    requests.length = 0;
    await session.prompt('delta');
    assert.equal(requests.length, 1);
    assert.match(requests[0], /alpha/); assert.match(requests[0], /delta/);
    assert.doesNotMatch(requests[0], /SECRET-BETA|gamma/, 'what the branch dropped is in neither the view nor the replay');
    assert.deepEqual(await stored(), [...full.slice(0, 2), 'user|delta', 'talk|answer to delta']);

    // Back to the old leaf in /tree: delta's branch leaves, the old one returns.
    notes.length = 0;
    await session.navigateTree(oldLeaf, { summarize: false });
    assert.deepEqual(await stored(), full);
    assert.match(notes[0], /^OptChat followed the tree: 2 messages left fixture's memory, 4 messages came back \(6 now\)\./);
    requests.length = 0;
    await session.prompt('epsilon');
    assert.match(requests[0], /SECRET-BETA/); assert.doesNotMatch(requests[0], /delta/);

    // A paused import owns the profile's memory: the navigation is refused before Pi moves the branch.
    const leaf = manager.getLeafId(), id = '00000000-0000-4000-8000-000000000000', before = await stored();
    mkdirSync(join(profile, 'imports'), { recursive: true });
    writeFileSync(join(profile, 'imports', 'pending.json'), JSON.stringify({ id, mode: 'append', previous: '.', target: `memories/${id}`, created: new Date().toISOString(), added: 0, skipped: 0, total: 0, inputBytes: 0 }));
    notes.length = 0;
    const refused = await session.navigateTree(typedEntry('gamma'), { summarize: false });
    rmSync(join(profile, 'imports', 'pending.json'));
    assert.equal(refused.cancelled, true);
    assert.deepEqual(notes, ['Tree navigation is blocked: This profile has an import in progress. Use /optchat import to resume or discard it first.']);
    assert.equal(manager.getLeafId(), leaf, 'a refused navigation leaves the branch where it was');
    assert.deepEqual(await stored(), before);
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});
