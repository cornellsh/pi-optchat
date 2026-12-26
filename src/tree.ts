import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Kind, Memory } from './core/memory.ts';
import { said } from './core/messages.ts';
import { record } from './core/cache.ts';
import { imageRef } from './images.ts';
import { reportReceipt } from './pending-reports.ts';
import { asUser, DUPLICATE_REPORT, REPORT_TYPE, RUN_BOUNDARY } from './transcript.ts';

/** One memory entry that the session entry at `at` in its branch stands for. `loose`: `date` is when the session took a custom
 * message, which is at or after the date memory logged it with. `content` is the message's, for its images. */
export interface Line { at: number; kind: Kind; text: string; date: string; receipt?: string; loose?: true; content?: unknown }
/** How Pi's summary of a branch the user left reads in memory: tagged like another extension's message, so the compactor never
 * takes it for the user's words. */
export const BRANCH_SUMMARY = '[branch_summary] ';
const iso = (time: number) => Number.isFinite(time) ? new Date(time).toISOString() : '';

/** A branch as the lines `message_end` logs for it, in order. Pi's branch summaries are lines too: Pi sends them to the model,
 * and memory is all the model gets of the chat. */
export function branchLines(branch: readonly SessionEntry[]): Line[] {
  const lines: Line[] = [];
  let input = false;
  branch.forEach((entry, at) => {
    if (entry.type === 'custom' && entry.customType === RUN_BOUNDARY && record(entry.data)) { input = entry.data.state === 'start'; return; }
    if (entry.type === 'branch_summary') { lines.push({ at, kind: 'user', text: BRANCH_SUMMARY + entry.summary, date: entry.timestamp }); return; }
    const stored: AgentMessage | undefined = entry.type === 'message' ? entry.message : entry.type === 'custom_message'
      ? { role: 'custom', customType: entry.customType, content: entry.content, display: entry.display, timestamp: Date.parse(entry.timestamp) } : undefined;
    if (!stored) return;
    const first = input; if (stored.role !== 'system') input = false;
    const report = stored.role === 'custom' && stored.customType === REPORT_TYPE;
    if (report && stored.content === DUPLICATE_REPORT) return;
    const id = report && entry.type === 'custom_message' && record(entry.details) && typeof entry.details.id === 'string' ? entry.details.id : undefined;
    const message = asUser(stored, first), date = iso(message.timestamp);
    const images = message.role === 'user' || message.role === 'toolResult' && message.toolName !== 'zoom';
    said(message, { kind: report ? 'work' : 'user', imageRef }).forEach(([kind, text], n) => lines.push({ at, kind, text, date,
      ...report ? { receipt: reportReceipt({ text, id }) } : {}, ...entry.type === 'custom_message' ? { loose: true as const } : {}, ...images && n === 0 ? { content: message.content } : {} }));
  });
  return lines;
}

const DAY = 86_400_000;
/** The latest entry before `before` that is `line`. Imported history is never a session's message. */
function find(memory: Pick<Memory, 'root' | 'text'>, line: Line, before: number) {
  const late = Date.parse(line.date) + 1000;
  for (let i = before - 1; i >= 0; i--) {
    const entry = memory.root[i];
    if (entry.kind !== line.kind || entry.origin) continue;
    if (line.receipt) { if (entry.receipt !== line.receipt) continue; }
    else if (line.loose) { const time = Date.parse(entry.date); if (!(time <= late && time >= late - DAY)) continue; }
    else if (entry.date !== line.date) continue;
    if (memory.text(i) === line.text) return i;
  }
  return undefined;
}

/** `cut`: the first message to leave memory, its length if none does. `stray`: how many of the `removed` are not on the branch
 * the user left (another session's, or an earlier branch's from before memory followed the tree). `missing`: the left branch has
 * lines and memory holds none of them. `gained`: what the new branch has past the point the two share, to log after the cut. */
export interface TreePlan { cut: number; removed: number; stray: number; missing: boolean; gained: Line[] }

/** What memory must do after the session moved from the branch `old` to the branch `next`, so it holds the chat as `next` tells it:
 * what `old` has past the entries both share leaves, what `next` has past them is logged. Memory only loses a tail, so everything
 * after the first message that leaves goes with it. */
export function planTree(memory: Pick<Memory, 'root' | 'text'>, old: readonly SessionEntry[], next: readonly SessionEntry[]): TreePlan {
  let shared = 0;
  while (shared < old.length && shared < next.length && old[shared].id === next[shared].id) shared++;
  const total = memory.root.length, left = branchLines(old).filter(line => line.at >= shared);
  // Newest first, each below the one found before it: two lines alike (parallel tool results in one millisecond) get an entry each.
  let cut = total, found = 0;
  for (const line of left.reverse()) {
    const at = find(memory, line, cut);
    if (at !== undefined) { cut = at; found++; }
  }
  return { cut, removed: total - cut, stray: total - cut - found, missing: left.length > 0 && !found, gained: branchLines(next).filter(line => line.at >= shared) };
}
