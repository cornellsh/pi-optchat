import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Memory } from '../src/memory.ts';
import { end, type Compressor } from '../src/core/memory.ts';
import { ACTIVE_MEMORY, memoryDirectory } from '../src/profiles.ts';
import { rewind, rewindChoices } from '../src/rewind.ts';
import { readImage } from '../src/store.ts';
import { removeDir } from './support.ts';

const summarize: Compressor = async ({ part }) => `summary ${part.l}:${part.i}`;
const temp = () => mkdtempSync(join(tmpdir(), 'optchat-rewind-test-'));
const files = (dir: string) => ['main', 'tree'].flatMap(sub => readdirSync(join(dir, sub)).map(name => `${sub}/${name}:${readFileSync(join(dir, sub, name), 'utf8')}`));
async function filled(dir: string, count: number) {
  const memory = new Memory(dir, summarize);
  for (let i = 0; i < count; i++) memory.append(i % 4 === 0 ? 'user' : i % 4 === 3 ? 'talk' : i % 4 === 1 ? 'tool' : 'echo', `message ${i} ${'x'.repeat(600)}`, '2026-06-01T00:00:00.000Z', `receipt-${i}`);
  await memory.settle(undefined, 'tree'); await memory.close();
  return memory;
}

test('rewind keeps the messages before the cut, the summaries that cover only those, and the old memory as it was', async () => {
  const dir = temp(); let old: Memory | undefined, next: Memory | undefined;
  try {
    old = await filled(dir, 11);
    mkdirSync(join(dir, 'images')); writeFileSync(join(dir, 'images', 'abc.png'), 'png');
    const before = files(dir), view = readFileSync(join(dir, 'view.json'), 'utf8');
    const done = rewind(dir, old, 6);
    assert.deepEqual({ previous: done.previous, kept: done.kept, removed: done.removed }, { previous: '.', kept: 6, removed: 5 });
    assert.equal(memoryDirectory(dir), join(dir, done.target));
    assert.deepEqual(files(dir), before); assert.equal(readFileSync(join(dir, 'view.json'), 'utf8'), view);
    next = new Memory(memoryDirectory(dir), summarize);
    assert.equal(next.root.length, 6);
    assert.deepEqual(next.entries(), old.entries().slice(0, 6));
    assert.ok([...next.tree.values()].every(node => end(node) <= 6));
    assert.equal(next.summary({ l: 2, i: 0 }), old.summary({ l: 2, i: 0 }));
    assert.equal(next.summary({ l: 1, i: 2 }), old.summary({ l: 1, i: 2 }));
    assert.equal(readImage(memoryDirectory(dir), 'abc')?.mimeType, 'image/png');
    assert.ok(!next.search('message 6').length);
    next.append('user', 'after the rewind'); await next.settle(undefined, 'tree'); await next.close();
    next = new Memory(memoryDirectory(dir), summarize);
    assert.equal(next.root.length, 7); assert.equal(next.text(6), 'after the rewind');
    assert.deepEqual(files(dir), before);
  } finally { await old?.close(); await next?.close(); removeDir(dir); }
});

test('a rewound memory rewinds again, and its pointer names the generation it came from', async () => {
  const dir = temp(); let old: Memory | undefined, second: Memory | undefined, third: Memory | undefined;
  try {
    old = await filled(dir, 9);
    const first = rewind(dir, old, 7);
    second = new Memory(memoryDirectory(dir), summarize); await second.settle(undefined, 'tree'); await second.close();
    const again = rewind(dir, second, 0);
    assert.equal(again.previous, first.target); assert.equal(again.kept, 0);
    assert.equal(JSON.parse(readFileSync(join(dir, again.target, 'rewind.json'), 'utf8')).previous, first.target);
    third = new Memory(memoryDirectory(dir), summarize);
    assert.equal(third.root.length, 0);
    third.append('user', 'fresh start'); await third.settle(undefined, 'tree');
    assert.equal(third.text(0), 'fresh start');
  } finally { await old?.close(); await second?.close(); await third?.close(); removeDir(dir); }
});

test('a rewind to a message that is not there changes nothing', async () => {
  const dir = temp(); let old: Memory | undefined;
  try {
    old = await filled(dir, 5);
    for (const id of [5, 6, -1, 1.5, NaN]) assert.throws(() => rewind(dir, old!, id), /No message/);
    assert.ok(!existsSync(join(dir, ACTIVE_MEMORY))); assert.ok(!existsSync(join(dir, 'memories')));
  } finally { await old?.close(); removeDir(dir); }
});

test('rewind choices list typed messages newest first, each starting with its id', async () => {
  const dir = temp(); let old: Memory | undefined;
  try {
    old = await filled(dir, 10);
    const choices = rewindChoices(old, 2);
    assert.deepEqual(choices.map(choice => Number.parseInt(choice, 10)), [8, 4]);
    assert.match(choices[0], /^8 · 2026-06-01 00:00 · message 8 x+…$/);
  } finally { await old?.close(); removeDir(dir); }
});
