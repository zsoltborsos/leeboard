import { basename } from 'node:path';
import type { Ctx } from '../context.js';
import { isActive, kindOfId, newestFirst, summarize, type Summary } from '../entry.js';
import { EXIT, usageError } from '../errors.js';
import { describeHold } from '../format.js';
import { jsonLine, result, type RunResult } from '../result.js';
import { viewFor } from '../scope.js';
import { listEntriesWithDiagnostics, type UnreadableEntriesDirectory, type UnreadableEntryFile } from '../store.js';
import { appendUsage } from '../usage.js';

export interface CheckData {
  project: string | null;
  /** Active holds in scope for the cwd whose `blocks` include the tag. Any hold means "blocked". */
  holds: Summary[];
  /** Unreadable hold-prefixed files in scope also block, regardless of tag. */
  unreadable: UnreadableEntryFile[];
  /** Unreadable entries directories in scope block, regardless of tag. */
  unreadableDirectories: UnreadableEntriesDirectory[];
  blocked: boolean;
}

/** Whether `tag` is blocked here, and why. Reads only: it records nothing. */
export function check(ctx: Ctx, tag: string): CheckData {
  if (tag.trim() === '') throw usageError('--blocks <tag> is required');
  const view = viewFor(ctx);
  const unreadableDirectories: UnreadableEntriesDirectory[] = [];
  const { entries, unreadable } = listEntriesWithDiagnostics(
    ctx.home, view.scopes, (id) => kindOfId(id) === 'hold', (failure) => unreadableDirectories.push(failure),
  );
  const holds = entries
    .filter((entry) => entry.kind === 'hold' && isActive(entry, ctx.now) && entry.blocks?.includes(tag))
    .sort(newestFirst)
    .map(summarize);
  const blocked = holds.length > 0 || unreadable.length > 0 || unreadableDirectories.length > 0;
  return { project: view.project, holds, unreadable, unreadableDirectories, blocked };
}

/** Query and record the call best-effort, owning the CLI output and exit code. */
export function checkCommand(ctx: Ctx, { tag, json }: { tag: string; json?: boolean }, startedAt = performance.now()): RunResult {
  const data = check(ctx, tag);
  const output = result(data.blocked ? EXIT.CHECK_BLOCKED : 0, json ? jsonLine([
    ...data.holds,
    ...data.unreadable.map(({ path, error }) => ({
      id: basename(path, '.md'),
      kind: 'hold',
      title: `Unreadable hold file: ${path} — could not be parsed: ${error.replace(/\s+/g, ' ').trim()}`,
      release: 'fix or remove this file',
      unreadable: true,
    })),
    ...data.unreadableDirectories.map(({ path, scope, error }) => ({
      kind: 'unreadable-directory', path, scope, error: error.replace(/\s+/g, ' ').trim(),
    })),
  ]) : renderCheck(data.holds, data.unreadable, data.unreadableDirectories));
  appendUsage(ctx, data.project, { command: 'check', tag, blocked: data.blocked, holds: data.holds.map(({ id }) => id) }, startedAt);
  return output;
}

/** One line per blocking hold or scan diagnostic; empty when clear. */
export function renderCheck(
  holds: Summary[], unreadable: UnreadableEntryFile[] = [], unreadableDirectories: UnreadableEntriesDirectory[] = [],
): string {
  return holds.map((hold) => `- [${hold.id}] ${describeHold(hold)}\n`).join('') +
    unreadable.map(({ path, error }) => `- ${path} — could not be parsed: ${error.replace(/\s+/g, ' ').trim()} — fix or remove this file\n`).join('') +
    unreadableDirectories.map(({ path, error }) => `- ${path} — could not scan entries directory: ${error.replace(/\s+/g, ' ').trim()}\n`).join('');
}
