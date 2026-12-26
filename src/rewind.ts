import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Memory } from './memory.ts';
import { end, flat, type Summary } from './core/memory.ts';
import { atomicWrite } from './store.ts';
import { ACTIVE_MEMORY, generationPath } from './profiles.ts';

export interface Rewind { previous: string; target: string; kept: number; removed: number }
const jsonl = (items: readonly unknown[]) => items.map(item => JSON.stringify(item) + '\n').join('');

/** Call only while holding the profile lock, after closing `old`. Message `id` and everything after it leave the chat: a new
 * memory generation takes the messages before `id` and every summary that covers only those, and the profile points at it.
 * `old`'s files stay as they are, so pointing `active-memory.json` back at `previous` undoes it. The pointer is written last:
 * a crash before it leaves an unused directory. A summary that reaches past `id` is left out and built again. */
export function rewind(dir: string, old: Memory, id: number): Rewind {
  const total = old.root.length;
  if (!Number.isSafeInteger(id) || id < 0 || id >= total) throw new Error(`No message ${id} to rewind to: the chat has messages 0 to ${total - 1}.`);
  const target = `memories/${randomUUID()}`, path = generationPath(dir, target);
  for (const sub of ['main', 'tree']) mkdirSync(join(path, sub), { recursive: true, mode: 0o700 });
  atomicWrite(join(path, 'main', '000-rewind.jsonl'), jsonl(old.entries().slice(0, id)));
  const nodes = [...old.tree.values()].flatMap((node): Summary[] => {
    const text = end(node) <= id ? old.summary(node) : undefined;
    return text === undefined ? [] : [{ l: node.l, i: node.i, text, size: node.size }];
  });
  atomicWrite(join(path, 'tree', '000-rewind.jsonl'), jsonl(nodes));
  // Kept messages name their images by hash, and a store reads images from its own directory only.
  if (existsSync(join(old.directory, 'images'))) cpSync(join(old.directory, 'images'), join(path, 'images'), { recursive: true });
  const previous = relative(dir, old.directory).split(sep).join('/') || '.';
  atomicWrite(join(path, 'rewind.json'), JSON.stringify({ previous, cut: id, removed: total - id, created: new Date().toISOString() }, null, 2));
  atomicWrite(join(dir, ACTIVE_MEMORY), JSON.stringify(target));
  return { previous, target, kept: id, removed: total - id };
}

/** The latest `limit` messages the user typed, newest first, as picker labels that start with the message id. */
export function rewindChoices(memory: Memory, limit = 40) {
  const labels: string[] = [];
  for (let i = memory.root.length - 1; i >= 0 && labels.length < limit; i--) {
    const { kind, origin, date } = memory.root[i];
    if (kind !== 'user' || origin) continue;
    const text = flat(memory.text(i)).trim();
    labels.push(`${i} · ${date.slice(0, 16).replace('T', ' ')} · ${[...text].slice(0, 80).join('')}${[...text].length > 80 ? '…' : ''}`);
  }
  return labels;
}
