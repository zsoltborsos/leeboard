import { readFileSync, rmSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from './context.js';
import { assertNoCredentials } from './credentials.js';
import { displayStatus, type Entry, isActive, isValidTarget, KINDS, type Kind, makeId, projectScope, type RevisionBefore, type Status, timestamp } from './entry.js';
import { EXIT, LeeboardError } from './errors.js';
import { type LogEvent, type LogLine, logChange } from './log.js';
import { type EntryAction, type PolicyAction, requirePermission } from './policy.js';
import { resolveProject } from './projects.js';
import { appendRevision, createEntryFile, deleteEntryFiles, findEntry, listEntries, scopeDir, withRevisionLock, writeEntry, writeFileAtomic } from './store.js';

// Every change to a stored entry goes through this module. Creation is lock-free;
// changeStore holds the lock for changes to existing entries and pairs writes with logging.

export interface StoreChange {
  /** Every readable entry, read under the lock. */
  entries(): Entry[];
  /** Find by id prefix (exit 4 when unknown or ambiguous). */
  find(idPrefix: string): Entry;
  /** Create and log a new entry within this change. */
  create(input: NewEntry): Entry;
  /** Atomic write, then its log line. */
  save(entry: Entry, event: LogEvent, options?: { previousScope?: string; revision?: LogLine['revision'] }): void;
  /** Revise and archive an active entry without reacquiring the lock. */
  revise(idPrefix: string, input: RevisionInput): Entry;
  /** Close an active request without reacquiring the lock. */
  closeRequest(idPrefix: string, note?: string): Entry;
  /** Delete the entry file and its revision history, then log `purged`. */
  remove(entry: Entry): void;
}

/**
 * Change existing entries. Check owner permission first if requested (exit 6, nothing
 * written on refusal), then hold the store lock for the synchronous `change` callback.
 * Use the StoreChange methods only within that callback. `validate`, if supplied,
 * runs after permission and before locking, and must not read or write entries.
 * `rollbackOnLogFailure` restores a newly created or saved entry if its log write fails.
 */
export function changeStore<T>(
  ctx: Ctx,
  change: (store: StoreChange) => T,
  { ownerAction, validate, rollbackOnLogFailure = false }: {
    ownerAction?: Exclude<PolicyAction, { entry: unknown }>['action']; validate?: () => void; rollbackOnLogFailure?: boolean;
  } = {},
): T {
  if (ownerAction !== undefined) requirePermission(ctx.identity, { action: ownerAction });
  validate?.();
  return withRevisionLock(ctx.home, () => {
    const store: StoreChange = {
      entries: () => listEntries(ctx.home),
      find: (idPrefix) => findEntry(ctx.home, idPrefix),
      create: (input) => create(ctx, input, rollbackOnLogFailure),
      save(entry, event, options) {
        const { previousScope = entry.scope, revision } = options ?? {};
        const rollback = rollbackOnLogFailure ? restoreEntry(ctx.home, entry, previousScope, revision) : undefined;
        writeEntry(ctx.home, entry, previousScope);
        logSavedEntry(ctx, entry, event, revision, rollback);
      },
      revise(idPrefix, input) {
        validateRevision(input);
        return reviseLocked(ctx, store, idPrefix, input);
      },
      closeRequest(idPrefix, note) {
        assertNoCredentials({ note });
        return transitionLocked(ctx, store, idPrefix, 'close', note);
      },
      remove(entry) {
        deleteEntryFiles(ctx.home, entry);
        logChange(ctx, entry, 'purged');
      },
    };
    return change(store);
  });
}

const entryPath = (home: string, scope: string, id: string) => join(scopeDir(home, scope), `${id}.md`);

function restoreEntry(home: string, entry: Entry, previousScope: string, revision?: LogLine['revision']): () => void {
  const path = entryPath(home, previousScope, entry.id);
  const before = readFileSync(path, 'utf8');
  return () => {
    writeFileAtomic(path, before);
    if (previousScope !== entry.scope) rmSync(entryPath(home, entry.scope, entry.id));
    // The lock is still held: only this failed revision's snapshot is beyond its offset.
    if (revision) truncateSync(join(home, 'revisions', `${entry.id}.jsonl`), revision.offset);
  };
}

function logSavedEntry(ctx: Ctx, entry: Entry, event: LogEvent, revision?: LogLine['revision'], rollback?: () => void): void {
  try {
    logChange(ctx, entry, event, revision);
  } catch (error) {
    try {
      rollback?.();
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], `could not log or restore ${entry.id}: ${error}; ${restoreError}`);
    }
    throw error;
  }
}

type Action = EntryAction | 'expire';
type Heading = 'Released' | 'Acknowledged' | 'Closed' | 'Reply' | 'Revoked' | 'Expired';

/**
 * The transitions: the kinds each change applies to (any kind when absent), the status it
 * leads to (unchanged when absent) and the section it appends. Every change needs an
 * active entry.
 */
const CHANGES: Record<Exclude<Action, 'create'>, { verb: string; kinds?: Kind[]; to?: Status; section?: Heading }> = {
  release: { verb: 'release', kinds: ['hold'], to: 'released', section: 'Released' },
  ack: { verb: 'ack', kinds: ['handoff'], to: 'done', section: 'Acknowledged' },
  close: { verb: 'close', kinds: ['request'], to: 'done', section: 'Closed' },
  reply: { verb: 'reply to', kinds: ['request'], section: 'Reply' },
  revoke: { verb: 'revoke', to: 'revoked', section: 'Revoked' },
  supersede: { verb: 'supersede', to: 'superseded' },
  revise: { verb: 'revise' },
  expire: { verb: 'expire', to: 'expired', section: 'Expired' },
};

export interface NewEntry {
  kind: string;
  title: string;
  body?: string;
  /** `global`, `machine` or `project:<name>`; default is the resolved project, else global. */
  scope?: string;
  until?: string;
  release?: string;
  blocks?: string[];
  holder?: string;
  to?: string;
}

export type RevisionInput = Partial<Omit<NewEntry, 'kind'>>;

/** Exit 5 unless the entry is active (not lapsed) and one of the kinds the change applies to. */
function requireApplies(entry: Entry, action: Exclude<Action, 'create' | 'expire'>, now: Date): void {
  const { verb, kinds } = CHANGES[action];
  if (isActive(entry, now) && (!kinds || kinds.includes(entry.kind))) return;
  const wanted = kinds ? `an active ${kinds.join(' or ')}` : 'an active entry';
  throw new LeeboardError(
    `cannot ${verb} ${entry.id}: needs ${wanted} (it is a ${entry.kind}, status ${displayStatus(entry, now)})`,
    EXIT.BAD_TRANSITION,
  );
}

function requireText(flag: string, text: string): string {
  if (text.trim() === '') throw new LeeboardError(`${flag} is required`, EXIT.USAGE);
  return text;
}

function usage(message: string): LeeboardError {
  return new LeeboardError(message, EXIT.USAGE);
}

function checkFieldCredentials(input: RevisionInput & { kind?: string }): void {
  assertNoCredentials({
    kind: input.kind, scope: input.scope, title: input.title, body: input.body,
    release: input.release, holder: input.holder, to: input.to,
    blocks: input.blocks?.join(','), until: input.until,
  });
}

/** Normalize only supplied fields: omission must never clear a revision field. */
function normalizeFields(input: RevisionInput): RevisionInput {
  const fields: RevisionInput = {};
  if (input.title !== undefined) fields.title = input.title.replace(/\s+/g, ' ').trim();
  if (input.body !== undefined) fields.body = input.body.trim() ? input.body.trimEnd() + '\n' : '';
  if (input.release !== undefined) fields.release = input.release.replace(/\s+/g, ' ').trim();
  if (input.holder !== undefined) fields.holder = input.holder.trim();
  if (input.scope !== undefined) fields.scope = input.scope;
  if (input.until !== undefined) fields.until = input.until;
  if (input.to !== undefined) fields.to = input.to;
  if (input.blocks !== undefined) fields.blocks = [...input.blocks];
  return fields;
}

function isISODate(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const date = new Date(`${match[1]}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === match[1];
}

function validateFields(home: string, fields: NewEntry & { scope: string }): void {
  if (fields.title === '') throw usage('a title is required (--title)');
  if (fields.kind === 'hold' && !fields.release?.trim()) throw usage('a hold needs --release: when it ends');
  if (fields.kind === 'grant' && !fields.holder?.trim()) throw usage('a grant needs --holder');
  if (fields.kind === 'handoff' || fields.kind === 'request') {
    if (fields.to === undefined || !isValidTarget(fields.to)) {
      throw usage(`a ${fields.kind} needs --to project:<name>, session:<id>, harness:<name> or any`);
    }
  }
  if (fields.until !== undefined && !isISODate(fields.until)) {
    throw usage(`--until '${fields.until}' is not an ISO date`);
  }
  scopeDir(home, fields.scope);
}

/** A supplied `until` must still lie ahead: a past one would leave the entry lapsed at once. */
function requireFutureUntil(until: string | undefined, now: Date): void {
  if (until !== undefined && !isActive({ status: 'active', until }, now)) {
    throw usage(`--until '${until}' has already passed`);
  }
}

/** `## Heading (timestamp, who)` and the text, if any: a dated, attributed section for the end of a body. */
function section(heading: Heading, stamp: string, who: string, text: string): string {
  const trimmed = text.trim();
  return `## ${heading} (${stamp}, ${who})\n${trimmed === '' ? '' : `${trimmed}\n`}`;
}

/** The text of the first section with this heading, as `section` wrote it; null when there is none. */
export function readSection(body: string, heading: Heading): string | null {
  const match = new RegExp(`(?:^|\\n)## ${heading} \\([^\\n]*\\)\\n([\\s\\S]*?)(?=\\n## |\\s*$)`).exec(body);
  return match ? match[1]!.trim() : null;
}

function append(body: string, addition: string): string {
  return body === '' ? addition : body.replace(/\n*$/, '\n\n') + addition;
}

/**
 * Apply a checked change in memory and return the mutated entry without saving it.
 * Sections are signed `harness/session`, or with just the harness for expiry.
 */
function apply(ctx: Ctx, entry: Entry, action: Exclude<Action, 'create'>, text = ''): Entry {
  const { to, section: heading } = CHANGES[action];
  if (to) entry.status = to;
  const harness = ctx.identity.harness ?? 'unknown';
  const who = action === 'expire' ? harness : `${harness}/${ctx.identity.session ?? 'unknown'}`;
  if (heading && (action === 'expire' || text.trim() !== '')) {
    entry.body = append(entry.body, section(heading, timestamp(ctx.now), who, text));
  }
  entry.updated = timestamp(ctx.now);
  return entry;
}

/** Validate, reject credentials, then write the entry atomically and log it. */
export function createEntry(ctx: Ctx, input: NewEntry): Entry {
  return create(ctx, input, false);
}

function create(ctx: Ctx, input: NewEntry, rollbackOnLogFailure: boolean): Entry {
  checkFieldCredentials(input);
  if (!(KINDS as readonly string[]).includes(input.kind)) {
    throw usage(`unknown kind '${input.kind}' (use ${KINDS.join(', ')})`);
  }
  const kind = input.kind as Kind;
  requirePermission(ctx.identity, { action: 'create', entry: { id: '', kind, author: ctx.identity } });
  const normalized = normalizeFields(input);
  const title = normalized.title!;
  const body = normalized.body ?? '';
  const release = normalized.release;
  const scope = input.scope ?? defaultScope(ctx);
  validateFields(ctx.home, { ...normalized, kind, title, scope });
  requireFutureUntil(normalized.until, ctx.now);

  const stamp = timestamp(ctx.now);
  const entry: Entry = {
    id: makeId(kind, title),
    kind,
    scope,
    status: 'active',
    title,
    author: { ...ctx.identity },
    created: stamp,
    updated: stamp,
    body,
  };
  if (input.until !== undefined) entry.until = input.until;
  if (release) entry.release = release;
  if (input.blocks?.length) entry.blocks = input.blocks;
  if (input.holder) entry.holder = input.holder.trim();
  if (input.to !== undefined) entry.to = input.to;

  // A fresh random suffix on collision; five clashes in a row means something else is wrong.
  // Creation links without overwriting, so it does not need the mutation lock.
  let written = createEntryFile(ctx.home, entry);
  for (let attempt = 1; !written && attempt < 5; attempt++) {
    entry.id = makeId(kind, title);
    written = createEntryFile(ctx.home, entry);
  }
  if (!written) throw new Error(`could not allocate a unique id for '${title}'`);
  const rollback = rollbackOnLogFailure ? () => rmSync(entryPath(ctx.home, entry.scope, entry.id)) : undefined;
  logSavedEntry(ctx, entry, 'created', undefined, rollback);
  return entry;
}

function validateRevision(input: RevisionInput): void {
  checkFieldCredentials(input);
  if (!Object.values(input).some((value) => value !== undefined)) throw usage('revise needs at least one mutable field');
}

function reviseLocked(ctx: Ctx, store: StoreChange, idPrefix: string, input: RevisionInput): Entry {
  const entry = store.find(idPrefix);
  requirePermission(ctx.identity, { action: 'revise', entry });
  requireApplies(entry, 'revise', ctx.now);
  const candidate: Entry = { ...entry, ...normalizeFields(input) };
  validateFields(ctx.home, candidate);
  requireFutureUntil(input.until, ctx.now);
  const before: RevisionBefore = {
    title: entry.title, body: entry.body, scope: entry.scope, updated: entry.updated,
  };
  for (const key of ['until', 'release', 'holder', 'to'] as const) {
    if (entry[key] !== undefined) before[key] = entry[key];
  }
  if (entry.blocks !== undefined) before.blocks = [...entry.blocks];
  checkFieldCredentials(before); // Never copy hand-edited secrets into the archive.
  assertNoCredentials({ updated: before.updated });
  const fields = (['title', 'body', 'scope'] as const).filter((key) => candidate[key] !== entry[key]);
  const stamp = timestamp(ctx.now);
  const offset = appendRevision(ctx.home, entry.id, {
    ts: stamp, harness: ctx.identity.harness, session: ctx.identity.session, before,
  });
  candidate.updated = stamp;
  store.save(candidate, 'revised', { previousScope: entry.scope, revision: { offset, fields } });
  return candidate;
}

/** Revise an active entry in place, archiving its previous mutable fields first. */
export function reviseEntry(ctx: Ctx, idPrefix: string, input: RevisionInput): Entry {
  validateRevision(input);
  return changeStore(ctx, (store) => reviseLocked(ctx, store, idPrefix, input));
}

function defaultScope(ctx: Ctx): string {
  const { project } = resolveProject(ctx.home, ctx.cwd);
  return project ? projectScope(project) : 'global';
}

type Transition = 'release' | 'ack' | 'close' | 'reply' | 'revoke';

function transitionLocked(ctx: Ctx, store: StoreChange, idPrefix: string, action: Transition, text?: string): Entry {
  const entry = store.find(idPrefix);
  requirePermission(ctx.identity, { action, entry });
  requireApplies(entry, action, ctx.now);
  apply(ctx, entry, action, text);
  store.save(entry, CHANGES[action].to ? 'status' : 'updated');
  return entry;
}

/** Lifecycle lookup through persistence shares the revision gate, including scope moves. */
function transition(ctx: Ctx, idPrefix: string, action: Transition, text?: string): Entry {
  return changeStore(ctx, (store) => transitionLocked(ctx, store, idPrefix, action, text));
}

/** hold -> released; an optional note is appended to the body. */
export function releaseHold(ctx: Ctx, idPrefix: string, note?: string): Entry {
  assertNoCredentials({ note });
  return transition(ctx, idPrefix, 'release', note);
}

/** handoff -> done; an optional note is appended to the body. */
export function ackHandoff(ctx: Ctx, idPrefix: string, note?: string): Entry {
  assertNoCredentials({ note });
  return transition(ctx, idPrefix, 'ack', note);
}

/** request -> done; an optional note is appended to the body. */
export function closeRequest(ctx: Ctx, idPrefix: string, note?: string): Entry {
  assertNoCredentials({ note });
  return transition(ctx, idPrefix, 'close', note);
}

/** Append a reply section to an active request; it stays active. */
export function replyToRequest(ctx: Ctx, idPrefix: string, text: string): Entry {
  requireText('--body', text);
  assertNoCredentials({ reply: text });
  return transition(ctx, idPrefix, 'reply', text);
}

/** Any active entry -> revoked, with the reason appended to the body. */
export function revokeEntry(ctx: Ctx, idPrefix: string, reason: string): Entry {
  requireText('--reason', reason);
  assertNoCredentials({ reason });
  return transition(ctx, idPrefix, 'revoke', reason);
}

/** Old entry -> superseded; the replacement gains `supersedes: [old]`. Returns the replacement. */
export function supersedeEntry(ctx: Ctx, oldIdPrefix: string, newIdPrefix: string): Entry {
  return changeStore(ctx, (store) => {
    const old = store.find(oldIdPrefix);
    requirePermission(ctx.identity, { action: 'supersede', entry: old });
    const replacement = store.find(newIdPrefix);
    if (old.id === replacement.id) {
      throw new LeeboardError(`cannot supersede ${old.id} by itself`, EXIT.BAD_TRANSITION);
    }
    requireApplies(old, 'supersede', ctx.now);
    // A non-active replacement would retire the old entry into a chain that has already ended.
    if (!isActive(replacement, ctx.now)) {
      throw new LeeboardError(
        `cannot supersede ${old.id} by ${replacement.id}: the replacement must be active (it is status ${displayStatus(replacement, ctx.now)})`,
        EXIT.BAD_TRANSITION,
      );
    }
    replacement.supersedes = [...new Set([...(replacement.supersedes ?? []), old.id])];
    replacement.updated = timestamp(ctx.now);
    store.save(replacement, 'updated');
    store.save(apply(ctx, old, 'supersede'), 'status');
    return replacement;
  });
}

/**
 * Return the current entry and whether this call expired it, without mutating the input.
 * A dry run returns a proposed result without using the store. If the locked recheck
 * skips expiry, return the refreshed entry without writing it.
 */
export function expireLapsed(
  ctx: Ctx,
  entry: Entry,
  options: { dryRun?: boolean } = {},
): { entry: Entry; expired: boolean } {
  const lapsed = (candidate: Entry) => candidate.status === 'active' && !isActive(candidate, ctx.now);
  if (!lapsed(entry)) return { entry, expired: false };
  if (options.dryRun) return { entry: apply(ctx, { ...entry }, 'expire'), expired: true };
  return changeStore(ctx, (store) => {
    // Read the whole current record: fields may have been removed since the scan.
    const current = store.find(entry.id);
    if (!lapsed(current)) return { entry: current, expired: false };
    apply(ctx, current, 'expire');
    store.save(current, 'status');
    return { entry: current, expired: true };
  });
}
