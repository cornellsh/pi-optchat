import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { removeDir } from './support.ts';

const model = (id: string) =>
  ({ id, name: id, reasoning: true, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 });
// thinking_level_select is fired without being awaited, so a save may land a moment after the call that caused it.
const settled = () => new Promise(resolve => setTimeout(resolve, 60));

test('a model another extension stands in with is not saved as the profile\'s main model', async () => {
  // macOS's default TMPDIR can push the profile's lock socket past the Unix socket path limit.
  const dir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'oc-standin-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'home');
  let close = async () => {};
  try {
    createProfile('fixture');
    const profile = profilePath('fixture'), home = { provider: 'fixture', model: 'home', thinking: 'low' as const };
    saveConfig(profile, { ...loadConfig(profile), compactor: home, subagent: home, main: home });
    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', { baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions', models: [model('home'), model('standin'), model('other')] });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    let events: ExtensionAPI['events'] | undefined;
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat, pi => { events = pi.events; }] });
    await loader.reload();
    const manager = SessionManager.create(dir, join(dir, 'sessions'));
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'home'), resourceLoader: loader, settingsManager, sessionManager: manager });
    await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify: () => {} }, mode: 'print' });
    close = async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); };
    const saved = () => loadConfig(profile).main, pick = (id: string) => session.setModel(runtime.getModel('fixture', id)!);
    assert.ok(events, 'the probe extension loaded');

    events.emit('model:stand-in', { by: 'probe', model: 'fixture/standin' });
    await pick('standin');
    session.setThinkingLevel('high');
    await settled();
    assert.deepEqual(saved(), home, 'neither the stand-in nor its thinking level replaces the saved pick');

    await pick('home');
    session.setThinkingLevel('low');
    events.emit('model:stand-in', { by: 'probe', model: null });
    await settled();
    assert.deepEqual(saved(), home, 'going back writes the same pick');

    events.emit('model:stand-in', { by: 'probe', model: 'fixture/standin' });
    await pick('standin');
    await pick('other');
    await settled();
    assert.equal(saved()?.model, 'other', 'a different model picked while the stand-in is on is the user\'s pick');

    events.emit('model:stand-in', { by: 'probe', model: null });
    await pick('standin');
    await settled();
    assert.equal(saved()?.model, 'standin', 'once it is no longer a stand-in, the same model is saved like any other');

    events.emit('model:stand-in', 'garbage');
    events.emit('model:stand-in', { model: 'fixture/home' });
    await pick('home');
    await settled();
    assert.equal(saved()?.model, 'home', 'a malformed announcement marks nothing');
  } finally {
    await close();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});
