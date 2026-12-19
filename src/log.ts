import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from './context.js';
import { type Entry, KINDS, type Kind, STATUSES, type Status, timestamp } from './entry.js';
import { readEntry, writeFileAtomic } from './store.js';

const LOG_EVENTS = ['created', 'updated', 'status', 'revised', 'purged'] as const;
export const REVISION_FIELDS = ['title', 'body', 'scope', 'until', 'release', 'blocks', 'holder', 'to'] as const;

/** `purged` is the last line for an id: its entry file and revision history are gone. */
export type LogEvent = (typeof LOG_EVENTS)[number];

/** One change. No bodies: the log stays small and every line stays under 4 KB. */
export interface LogLine {
  ts: string;
  id: string;
  kind: Kind;
  scope: string;
  event: LogEvent;
  status: Status;
  harness: string | null;
  session: string | null;
  revision?: { offset: number; fields: (typeof REVISION_FIELDS)[number][] };
}

/** Reserved session shape for the deterministic writer, not the review agent. */
export function isOwnerReviewFinishSession(session: string | null): boolean {
  return session !== null && /^review-\d{8}T\d{6}Z-[0-9a-f]{8}-finish$/.test(session);
}

const MAX_LINE_BYTES = 4096;

function logPath(home: string): string {
  return join(home, 'log.jsonl');
}

export function appendLog(home: string, line: LogLine): void {
  const text = JSON.stringify(line) + '\n';
  if (Buffer.byteLength(text) >= MAX_LINE_BYTES) throw new Error('log line would reach 4 KB');
  mkdirSync(home, { recursive: true });
  appendFileSync(logPath(home), text, { flag: 'a' });
}

/** Record a change made by `ctx.identity` to `entry` (already written). */
export function logChange(ctx: Ctx, entry: Entry, event: LogEvent, revision?: LogLine['revision']): void {
  appendLog(ctx.home, {
    ts: timestamp(ctx.now),
    id: entry.id,
    kind: entry.kind,
    scope: entry.scope,
    event,
    status: entry.status,
    harness: ctx.identity.harness,
    session: ctx.identity.session,
    ...(revision === undefined ? {} : { revision }),
  });
}

export function logSize(home: string): number {
  try {
    return statSync(logPath(home)).size;
  } catch {
    return 0;
  }
}

/** Byte offset after the last newline in a single size snapshot, or zero if none. */
export function logCompleteEnd(home: string): number {
  let fd: number | undefined;
  try {
    fd = openSync(logPath(home), 'r');
    let end = fstatSync(fd).size;
    const buffer = Buffer.allocUnsafe(MAX_LINE_BYTES);
    while (end > 0) {
      const start = Math.max(0, end - MAX_LINE_BYTES);
      const length = end - start;
      let filled = 0;
      while (filled < length) {
        const bytes = readSync(fd, buffer, filled, length - filled, start + filled);
        if (bytes === 0) return 0;
        filled += bytes;
      }
      const newline = buffer.subarray(0, length).lastIndexOf(0x0a);
      if (newline !== -1) return start + newline + 1;
      end = start;
    }
    return 0;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isLogLine(value: unknown): value is LogLine {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { ts, id, kind, scope, event, status, harness, session, revision } = value as Record<string, unknown>;
  if (typeof ts !== 'string' || typeof id !== 'string' || typeof scope !== 'string' ||
    !KINDS.some((allowed) => allowed === kind) ||
    !LOG_EVENTS.some((allowed) => allowed === event) ||
    !STATUSES.some((allowed) => allowed === status) ||
    !(harness === null || typeof harness === 'string') ||
    !(session === null || typeof session === 'string')) return false;

  if (revision === undefined) return true;
  if (typeof revision !== 'object' || revision === null || Array.isArray(revision)) return false;
  const { offset, fields } = revision as Record<string, unknown>;
  return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 &&
    Array.isArray(fields) && fields.every((field) => REVISION_FIELDS.some((allowed) => allowed === field));
}

/**
 * Complete, valid records from byte `offset` to the end of the log. `end` counts
 * skipped corrupt lines but leaves a partially written trailing line for the next read.
 */
export function readLogSince(home: string, offset: number): { lines: LogLine[]; end: number } {
  let fd: number;
  try {
    fd = openSync(logPath(home), 'r');
  } catch {
    return { lines: [], end: 0 };
  }
  try {
    const size = fstatSync(fd).size;
    if (offset >= size) return { lines: [], end: size };
    const buffer = Buffer.alloc(size - offset);
    readSync(fd, buffer, 0, buffer.length, offset);
    const complete = buffer.subarray(0, buffer.lastIndexOf(0x0a) + 1);
    const lines: LogLine[] = [];
    for (const text of complete.toString('utf8').split('\n')) {
      if (text === '') continue;
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        continue;
      }
      if (isLogLine(value)) lines.push(value);
    }
    return { lines, end: offset + complete.length };
  } finally {
    closeSync(fd);
  }
}

/** The latest log line for an entry, with the entry as it is now. */
export interface LatestChange {
  line: LogLine;
  entry: Entry;
}

/**
 * Fold `lines` to the latest one per entry id, ordered by that latest event, each paired
 * with the entry as it is now. Lines for entries that no longer exist are dropped.
 */
export function latestChanges(home: string, lines: readonly LogLine[]): LatestChange[] {
  const latest = new Map<string, LogLine>();
  for (const line of lines) {
    latest.delete(line.id); // re-insert so the map stays in order of latest event
    latest.set(line.id, line);
  }
  const changes: LatestChange[] = [];
  for (const line of latest.values()) {
    const entry = readEntry(home, line.scope, line.id);
    if (entry) changes.push({ line, entry });
  }
  return changes;
}

function cursorPath(home: string, session: string): string {
  return join(home, 'state', 'cursors', `${session.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128)}.json`);
}

/** Byte offset into the log this session has seen, or null if it has no cursor yet. */
export function readCursor(home: string, session: string): number | null {
  return readOffset(cursorPath(home, session));
}

function readOffset(path: string): number | null {
  try {
    const { offset } = JSON.parse(readFileSync(path, 'utf8')) as { offset?: unknown };
    return Number.isInteger(offset) && (offset as number) >= 0 ? (offset as number) : null;
  } catch {
    return null;
  }
}

export function writeCursor(home: string, session: string, offset: number): void {
  writeOffset(cursorPath(home, session), offset);
}

function writeOffset(path: string, offset: number): void {
  writeFileAtomic(path, JSON.stringify({ offset }) + '\n');
}

/** The owner's store-wide cursor is independent of every session cursor. */
export function readReviewCursor(home: string): number {
  return readOffset(join(home, 'state', 'review.json')) ?? 0;
}

export function writeReviewCursor(home: string, offset: number): void {
  writeOffset(join(home, 'state', 'review.json'), offset);
}
