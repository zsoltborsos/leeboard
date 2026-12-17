import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from './context.js';
import { assertNoCredentials } from './credentials.js';
import { KINDS, timestamp, type Kind } from './entry.js';

/** Hard cap on a usage line, including the trailing newline. */
export const MAX_USAGE_BYTES = 4096;

interface UsageBase {
  ts: string;
  harness: string | null;
  session: string | null;
  project: string | null;
  cwd: string;
}

export interface BriefUsageLine extends UsageBase {
  command: 'brief';
  ms?: number;
  entries: number;
  chars: number;
  dropped?: number;
}

export interface CheckUsageLine extends UsageBase {
  command: 'check';
  ms?: number;
  tag: string;
  blocked: boolean;
  holds?: string[];
  guard?: boolean;
}

export type LookupUsageDetails =
  | { command: 'show'; id: string; kind: Kind }
  | { command: 'search'; hits: number };

type ShowUsageLine = UsageBase & { ms: number } & Extract<LookupUsageDetails, { command: 'show' }>;
type SearchUsageLine = UsageBase & { ms: number } & Extract<LookupUsageDetails, { command: 'search' }>;

export type UsageLine = BriefUsageLine | CheckUsageLine | ShowUsageLine | SearchUsageLine;

export type UsageDetails =
  | { command: 'brief'; entries: number; chars: number; dropped: number }
  | { command: 'check'; tag: string; blocked: boolean; holds: string[]; guard?: boolean }
  | LookupUsageDetails;

/**
 * Append one best-effort usage record. Any failure, including credential-like text, is
 * swallowed: command output and exit codes must not depend on telemetry.
 * No subprocesses, no network.
 */
export function appendUsage(ctx: Ctx, project: string | null, details: UsageDetails, startedAt: number): void {
  try {
    assertNoCredentials({
      session: ctx.identity.session ?? undefined,
      project: project ?? undefined,
      cwd: ctx.cwd,
      tag: details.command === 'check' ? details.tag : undefined,
      id: details.command === 'show' ? details.id : undefined,
    });
    if (details.command === 'check' && details.blocked) {
      for (const id of details.holds) assertNoCredentials({ hold: id });
    }

    const base = {
      ts: timestamp(ctx.now),
      harness: ctx.identity.harness,
      session: ctx.identity.session,
      project,
      cwd: ctx.cwd,
      ms: Math.floor(performance.now() - startedAt),
    };
    let record: UsageLine;
    switch (details.command) {
      case 'brief':
        record = { ...base, command: 'brief', entries: details.entries, chars: details.chars, dropped: details.dropped };
        break;
      case 'check':
        record = {
          ...base, command: 'check', tag: details.tag, blocked: details.blocked, guard: details.guard,
          ...(details.blocked ? { holds: details.holds } : {}),
        };
        break;
      case 'show':
        record = { ...base, command: 'show', id: details.id, kind: details.kind };
        break;
      case 'search':
        record = { ...base, command: 'search', hits: details.hits };
        break;
    }

    // Only `cwd` is allowed to shrink, and only the JSON payload, never the caller's value.
    let text = JSON.stringify(record) + '\n';
    while (Buffer.byteLength(text, 'utf8') >= MAX_USAGE_BYTES && record.cwd.length > 0) {
      record = { ...record, cwd: record.cwd.slice(0, Math.floor(record.cwd.length / 2)) };
      text = JSON.stringify(record) + '\n';
    }
    if (Buffer.byteLength(text, 'utf8') >= MAX_USAGE_BYTES) return;

    mkdirSync(join(ctx.home, 'state'), { recursive: true });
    appendFileSync(join(ctx.home, 'state', 'usage.jsonl'), text, { flag: 'a' });
  } catch {
    // telemetry is never allowed to affect the command
  }
}

const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';
const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

function parseUsageLine(raw: string): UsageLine | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.ts !== 'string' || Number.isNaN(Date.parse(obj.ts))) return null;
  if (!isNullableString(obj.harness) || !isNullableString(obj.session) || !isNullableString(obj.project)) return null;
  if (typeof obj.cwd !== 'string' || (obj.ms !== undefined && !isNonNegativeInteger(obj.ms))) return null;
  const common = {
    ts: obj.ts, harness: obj.harness, session: obj.session, project: obj.project, cwd: obj.cwd,
    ...(obj.ms === undefined ? {} : { ms: obj.ms }),
  };
  if (obj.command === 'brief') {
    if (!isNonNegativeInteger(obj.entries) || !isNonNegativeInteger(obj.chars)) return null;
    if (obj.dropped !== undefined && !isNonNegativeInteger(obj.dropped)) return null;
    return {
      ...common, command: 'brief', entries: obj.entries, chars: obj.chars,
      ...(obj.dropped === undefined ? {} : { dropped: obj.dropped }),
    };
  }
  if (obj.command === 'check') {
    if (typeof obj.tag !== 'string' || typeof obj.blocked !== 'boolean') return null;
    const { holds } = obj;
    if (holds !== undefined && (!obj.blocked || !Array.isArray(holds) ||
      !holds.every((id) => typeof id === 'string' && id.length > 0))) return null;
    return {
      ...common, command: 'check', tag: obj.tag, blocked: obj.blocked,
      ...(holds === undefined ? {} : { holds }),
      ...(typeof obj.guard === 'boolean' ? { guard: obj.guard } : {}),
    };
  }
  if (obj.ms === undefined) return null;
  if (obj.command === 'show') {
    const kind = KINDS.find((kind) => kind === obj.kind);
    if (kind === undefined || typeof obj.id !== 'string' || obj.id.length === 0) return null;
    return { ...common, command: 'show', id: obj.id, kind, ms: obj.ms };
  }
  if (obj.command === 'search' && isNonNegativeInteger(obj.hits)) {
    return { ...common, command: 'search', hits: obj.hits, ms: obj.ms };
  }
  return null;
}

/**
 * Usage records, oldest first. Missing file is empty. Only newline-terminated records are
 * read, so a partially written trailing line is ignored; malformed lines are skipped
 * without hiding later valid ones. Never creates anything.
 */
export function readUsage(home: string): UsageLine[] {
  let text: string;
  try {
    text = readFileSync(join(home, 'state', 'usage.jsonl'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: UsageLine[] = [];
  const parts = text.split('\n');
  for (let index = 0; index < parts.length - 1; index++) {
    const line = parseUsageLine(parts[index]!);
    if (line !== null) records.push(line);
  }
  return records;
}

/** A count with its sample size; `lowSample` marks any sample under 10. */
export interface Metric {
  count: number;
  n: number;
  lowSample: boolean;
}

export interface HarnessSessions {
  harness: string | null;
  sessions: Metric;
}

export interface ProjectCalls {
  project: string | null;
  calls: Metric;
}

export interface TagCalls {
  tag: string;
  calls: Metric;
}

interface IdCalls {
  id: string;
  calls: Metric;
}

interface MedianSample {
  median: number | null;
  n: number;
}

interface TimingSample extends MedianSample {
  p90: number | null;
}

export interface UsageReport {
  since: string | null;
  brief: {
    calls: Metric;
    sessions: Metric;
    anonymous: Metric;
    byHarness: HarnessSessions[];
    byProject: ProjectCalls[];
    ms: TimingSample;
    droppedCalls: Metric;
    dropped: MedianSample;
  };
  check: {
    calls: Metric;
    blocked: Metric;
    sessions: Metric;
    anonymous: Metric;
    byTag: TagCalls[];
    ms: TimingSample;
    byHold: IdCalls[];
  };
  show: {
    calls: Metric;
    sessions: Metric;
    byId: IdCalls[];
  };
  search: {
    calls: Metric;
    zeroHits: Metric;
  };
}

const metric = (count: number, n: number): Metric => ({ count, n, lowSample: n < 10 });

function sessionKey(line: UsageLine): string | null {
  return line.session === null ? null : `${line.harness ?? ''}\u0000${line.session}`;
}

/** Distinct `(harness, session)` pairs, over the identified calls that carry a session id. */
function sessionMetric(lines: UsageLine[]): Metric {
  const identified = lines.filter((line) => line.session !== null);
  return metric(new Set(identified.map((line) => sessionKey(line)!)).size, identified.length);
}

function groupBy<T, K>(items: T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

/** Null keys sort first, then plain code-point order; independent of locale. */
function compareNullable(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

function harnessBreakdown(briefs: BriefUsageLine[]): HarnessSessions[] {
  const identified = briefs.filter((line) => line.session !== null);
  return [...groupBy(identified, (line) => line.harness).entries()]
    .map(([harness, group]) => ({ harness, sessions: sessionMetric(group) }))
    .sort((a, b) => compareNullable(a.harness, b.harness));
}

function projectBreakdown(briefs: BriefUsageLine[]): ProjectCalls[] {
  return [...groupBy(briefs, (line) => line.project).entries()]
    .map(([project, group]) => ({ project, calls: metric(group.length, group.length) }))
    .sort((a, b) => compareNullable(a.project, b.project));
}

function tagBreakdown(checks: CheckUsageLine[]): TagCalls[] {
  return [...groupBy(checks, (line) => line.tag).entries()]
    .map(([tag, group]) => ({ tag, calls: metric(group.length, group.length) }))
    .sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
}

function sortedObservations<T>(lines: T[], valueOf: (line: T) => number | undefined): number[] {
  const values: number[] = [];
  for (const line of lines) {
    const value = valueOf(line);
    if (value !== undefined) values.push(value);
  }
  return values.sort((a, b) => a - b);
}

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle]!;
  if (sorted.length % 2 === 1) return upper;
  const lower = sorted[middle - 1]!;
  return lower + (upper - lower) / 2;
}

function timings(lines: Array<BriefUsageLine | CheckUsageLine>): TimingSample {
  const values = sortedObservations(lines, (line) => line.ms);
  const n = values.length;
  return { median: median(values), p90: values[Math.ceil(0.9 * n) - 1] ?? null, n };
}

function topIds(ids: Iterable<string>): IdCalls[] {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...counts]
    .sort(([a, aCount], [b, bCount]) => bCount - aCount || compareNullable(a, b))
    .slice(0, 10)
    .map(([id, count]) => ({ id, calls: metric(count, count) }));
}

/** Aggregate records in the window. `since` is inclusive; null means all complete records. */
export function summarizeUsage(lines: UsageLine[], since: Date | null): UsageReport {
  const cutoff = since?.getTime() ?? null;
  const inWindow = cutoff === null ? lines : lines.filter((line) => Date.parse(line.ts) >= cutoff);
  const briefs = inWindow.filter((line): line is BriefUsageLine => line.command === 'brief');
  const checks = inWindow.filter((line): line is CheckUsageLine => line.command === 'check');
  const shows = inWindow.filter((line): line is ShowUsageLine => line.command === 'show');
  const searches = inWindow.filter((line): line is SearchUsageLine => line.command === 'search');
  const dropped = sortedObservations(briefs, (line) => line.dropped);
  const blocked = checks.filter((line) => line.blocked);

  return {
    since: since?.toISOString() ?? null,
    brief: {
      calls: metric(briefs.length, briefs.length),
      sessions: sessionMetric(briefs),
      anonymous: metric(briefs.filter((line) => line.session === null).length, briefs.length),
      byHarness: harnessBreakdown(briefs),
      byProject: projectBreakdown(briefs),
      ms: timings(briefs),
      droppedCalls: metric(dropped.filter((count) => count > 0).length, dropped.length),
      dropped: { median: median(dropped), n: dropped.length },
    },
    check: {
      calls: metric(checks.length, checks.length),
      blocked: metric(blocked.length, checks.length),
      sessions: sessionMetric(checks),
      anonymous: metric(checks.filter((line) => line.session === null).length, checks.length),
      byTag: tagBreakdown(checks),
      ms: timings(checks),
      byHold: topIds(blocked.flatMap((line) => line.holds ? [...new Set(line.holds)] : [])),
    },
    show: {
      calls: metric(shows.length, shows.length),
      sessions: sessionMetric(shows),
      byId: topIds(shows.map((line) => line.id)),
    },
    search: {
      calls: metric(searches.length, searches.length),
      zeroHits: metric(searches.filter((line) => line.hits === 0).length, searches.length),
    },
  };
}
