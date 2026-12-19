import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { type Entry, HARNESSES, parseEntry, PROJECT_NAME, projectScope, type RevisionRecord, scopeProject, serializeEntry } from './entry.js';
import { EXIT, LeeboardError } from './errors.js';

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;
const LOCK_POLL_MS = 10;

/** `LEEBOARD_HOME`, else `~/.leeboard`. */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.LEEBOARD_HOME || join(homedir(), '.leeboard');
}

/** Create the store layout. Safe to repeat; never overwrites an existing log or .gitignore. */
export function initStore(home: string): void {
  for (const dir of ['global/entries', 'machine/entries', 'projects', 'state']) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  writeFileSync(join(home, 'log.jsonl'), '', { flag: 'a' });
  if (!existsSync(join(home, '.gitignore'))) writeFileSync(join(home, '.gitignore'), 'state/\n');
}

/** Write via a temp file in the same directory, then rename, so readers never see a partial file. */
export function writeFileAtomic(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmp, content, { flag: 'wx' });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** `<home>/projects/<name>`: a project's folder, holding `project.md` and `entries/`. */
export function projectDir(home: string, name: string): string {
  return join(home, 'projects', name);
}

/** Names of the folders under `<home>/projects` that are valid project names, sorted; [] when there are none. */
export function projectNames(home: string): string[] {
  try {
    return readdirSync(join(home, 'projects'), { withFileTypes: true })
      .filter((dir) => dir.isDirectory() && PROJECT_NAME.test(dir.name))
      .map((dir) => dir.name)
      .sort();
  } catch {
    return [];
  }
}

/** `global`, `machine` or `project:<name>` -> the directory holding that scope's entry files. */
export function scopeDir(home: string, scope: string): string {
  if (scope === 'global' || scope === 'machine') return join(home, scope, 'entries');
  const name = scopeProject(scope);
  if (name !== null) return join(projectDir(home, name), 'entries');
  throw new LeeboardError(`invalid scope '${scope}' (use global, machine or project:<name>)`, EXIT.USAGE);
}

export function allScopes(home: string): string[] {
  return ['global', 'machine', ...projectNames(home).map(projectScope)];
}

function entryFiles(home: string, scope: string, onUnreadableDirectory?: (failure: UnreadableEntriesDirectory) => void): string[] {
  let path: string | undefined;
  try {
    path = scopeDir(home, scope);
    return readdirSync(path).filter((name) => name.endsWith('.md') && !name.startsWith('.'));
  } catch (error) {
    if (onUnreadableDirectory && path !== undefined && (error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      onUnreadableDirectory({ path, scope, error: error instanceof Error ? error.message : String(error) });
    }
    return [];
  }
}

/** Filename-based lookup for brief IDs: null means a hash is ambiguous or shadowed. */
export function uniqueEntryIdsByHash(home: string): Map<string, string | null> {
  const ids = new Map<string, string | null>();
  for (const scope of allScopes(home)) {
    for (const file of entryFiles(home, scope)) {
      const id = file.slice(0, -'.md'.length);
      const hash = /-([0-9a-f]{4})$/.exec(id)?.[1];
      if (hash) ids.set(hash, ids.has(hash) ? null : id);
      // findEntry tries exact and prefix matches before looking at suffixes.
      const prefix = /^([0-9a-f]{4})/.exec(id)?.[1];
      if (prefix) ids.set(prefix, null);
    }
  }
  return ids;
}

export function writeEntry(home: string, entry: Entry, previousScope?: string): void {
  writeFileAtomic(join(scopeDir(home, entry.scope), `${entry.id}.md`), serializeEntry(entry));
  if (previousScope !== undefined && previousScope !== entry.scope) {
    rmSync(join(scopeDir(home, previousScope), `${entry.id}.md`));
  }
}

export function deleteEntryFiles(home: string, entry: Entry): void {
  rmSync(join(scopeDir(home, entry.scope), `${entry.id}.md`));
  rmSync(join(home, 'revisions', `${entry.id}.jsonl`), { force: true });
}

/** Acquisition time, falling back to directory mtime for missing or damaged ownership data. */
function lockTime(lock: string, mtime: number): number {
  try {
    const { ts } = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));
    const time = typeof ts === 'number' ? ts : typeof ts === 'string' ? Date.parse(ts) : NaN;
    return Number.isFinite(time) ? time : mtime;
  } catch {
    return mtime;
  }
}

/**
 * Claim recovery inside this directory before renaming it. A losing waiter cannot
 * rename a newly acquired lock after the winner removes the old one. If a reaper
 * itself dies, a later reaper can claim inside its aged marker instead.
 */
function claimRecovery(lock: string, now: number): boolean {
  let claim = join(lock, '.recovering');
  while (true) {
    try {
      mkdirSync(claim);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return false;
      if (code !== 'EEXIST') throw error;
      try {
        if (now - statSync(claim).mtimeMs <= LOCK_STALE_MS) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
      claim = join(claim, '.recovering');
    }
  }
}

function recoverStaleLock(lock: string): boolean {
  try {
    const before = statSync(lock);
    const now = Date.now();
    if (now - lockTime(lock, before.mtimeMs) <= LOCK_STALE_MS || !claimRecovery(lock, now)) return false;
    const current = statSync(lock);
    // Recheck identity after claiming: the old directory may already have been replaced.
    if (current.dev !== before.dev || current.ino !== before.ino || current.birthtimeMs !== before.birthtimeMs) return false;
    const retired = `${lock}.stale-${randomBytes(8).toString('hex')}`;
    renameSync(lock, retired);
    rmSync(retired, { recursive: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; // Another writer/reaper won; retry mkdir.
    throw error;
  }
}

/**
 * Serialize revisions, lifecycle mutations and project registry mutations from lookup
 * through persistence, including scope moves and both entries in a supersede.
 * Entry creation stays lock-free.
 * Recover locks older than ten seconds using owner.json's acquisition ts (or directory
 * mtime for unreadable/missing ownership data), never PID liveness across namespaces.
 * One reaper claims and renames the stale directory before removing it; losers retry.
 * Fresh locks are waited on, with a bounded wait long enough to recover an abandoned one.
 */
export function withRevisionLock<T>(home: string, change: () => T): T {
  const dir = join(home, 'state');
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'revision.lock');
  const deadline = performance.now() + LOCK_WAIT_MS;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (recoverStaleLock(lock)) continue;
      if (performance.now() >= deadline) throw new Error(`timed out waiting for ${lock}`);
      Atomics.wait(wait, 0, 0, LOCK_POLL_MS);
    }
  }
  try {
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }) + '\n');
    return change();
  } finally {
    rmSync(lock, { recursive: true });
  }
}

/**
 * History is lazy, git-tracked, append-only, and not subject to the change log's size
 * limit. Call under withRevisionLock, including the snapshot read, to keep offsets exact.
 */
export function appendRevision(home: string, id: string, record: RevisionRecord): number {
  const dir = join(home, 'revisions');
  mkdirSync(dir, { recursive: true });
  const fd = openSync(join(dir, `${id}.jsonl`), 'a');
  try {
    const offset = fstatSync(fd).size;
    appendFileSync(fd, JSON.stringify(record) + '\n', 'utf8');
    return offset;
  } finally {
    closeSync(fd);
  }
}

/** Read exactly one complete record at a byte boundary; damaged history is non-fatal. */
export function readRevision(home: string, id: string, offset: number): RevisionRecord | null {
  if (!Number.isSafeInteger(offset) || offset < 0) return null;
  let fd: number | undefined;
  try {
    fd = openSync(join(home, 'revisions', `${id}.jsonl`), 'r');
    const chunk = Buffer.alloc(4096);
    if (offset > 0 && (readSync(fd, chunk, 0, 1, offset - 1) !== 1 || chunk[0] !== 10)) return null;
    const parts: Buffer[] = [];
    let position = offset;
    while (true) {
      const count = readSync(fd, chunk, 0, chunk.length, position);
      if (count === 0) return null;
      const end = chunk.subarray(0, count).indexOf(10);
      parts.push(Buffer.from(chunk.subarray(0, end < 0 ? count : end)));
      if (end >= 0) break;
      position += count;
    }
    const record = JSON.parse(Buffer.concat(parts).toString('utf8')) as RevisionRecord;
    if (!record || typeof record.ts !== 'string' ||
      !(record.harness === null || HARNESSES.includes(record.harness)) ||
      !(record.session === null || typeof record.session === 'string')) return null;
    const before = record.before;
    if (!before || !['title', 'body', 'scope', 'updated'].every((key) => typeof before[key as keyof typeof before] === 'string')) return null;
    if (!['until', 'release', 'holder', 'to'].every((key) => {
      const value = before[key as keyof typeof before];
      return value === undefined || typeof value === 'string';
    })) return null;
    if (before.blocks !== undefined && (!Array.isArray(before.blocks) || !before.blocks.every((item) => typeof item === 'string'))) return null;
    return record;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Write a new entry only if no file with its id exists yet. Linking the complete temp file
 * into place is atomic and fails on an existing name, so a colliding id never overwrites.
 * Returns false on a collision.
 */
export function createEntryFile(home: string, entry: Entry): boolean {
  const path = join(scopeDir(home, entry.scope), `${entry.id}.md`);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmp, serializeEntry(entry), { flag: 'wx' });
    linkSync(tmp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Every readable entry in the given scopes (default: all) whose id passes `idFilter`
 * (checked on the file name, before parsing). Unreadable files are skipped.
 */
export function listEntries(
  home: string,
  scopes: string[] = allScopes(home),
  idFilter: (id: string) => boolean = () => true,
): Entry[] {
  return listEntriesWithDiagnostics(home, scopes, idFilter).entries;
}

export interface UnreadableEntryFile {
  path: string;
  scope: string;
  error: string;
}

export interface UnreadableEntriesDirectory {
  path: string;
  scope: string;
  error: string;
}

/**
 * The same tolerant scan as `listEntries`, including individual read/parse failures.
 * The optional callback reports directory read failures other than ENOENT.
 */
export function listEntriesWithDiagnostics(
  home: string,
  scopes: string[] = allScopes(home),
  idFilter: (id: string) => boolean = () => true,
  onUnreadableDirectory?: (failure: UnreadableEntriesDirectory) => void,
): { entries: Entry[]; unreadable: UnreadableEntryFile[] } {
  const entries: Entry[] = [];
  const unreadable: UnreadableEntryFile[] = [];
  for (const scope of scopes) {
    for (const file of entryFiles(home, scope, onUnreadableDirectory)) {
      if (!idFilter(file.slice(0, -'.md'.length))) continue;
      const path = join(scopeDir(home, scope), file);
      try {
        entries.push(parseEntry(readFileSync(path, 'utf8')));
      } catch (error) {
        unreadable.push({ path, scope, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return { entries, unreadable };
}

/** The entry `id` in `scope`, or null if it is missing or unreadable. */
export function readEntry(home: string, scope: string, id: string): Entry | null {
  try {
    return parseEntry(readFileSync(join(scopeDir(home, scope), `${id}.md`), 'utf8'));
  } catch {
    return null;
  }
}

/** Find an entry by exact ID, unique nonempty prefix, or four-character hash suffix. Exit 4 otherwise. */
export function findEntry(home: string, idPrefix: string): Entry {
  if (idPrefix === '') throw new LeeboardError('an entry ID is required', EXIT.UNKNOWN_ID);
  const candidates = allScopes(home).flatMap((scope) =>
    entryFiles(home, scope).map((file) => ({ scope, id: file.slice(0, -'.md'.length) })),
  );
  const exact = candidates.filter((candidate) => candidate.id === idPrefix);
  let matches = exact.length > 0 ? exact : candidates.filter((candidate) => candidate.id.startsWith(idPrefix));
  // Sessions quote an entry by its four-character hash, the id's last segment.
  if (matches.length === 0 && /^[0-9a-f]{4}$/.test(idPrefix)) {
    matches = candidates.filter((candidate) => candidate.id.endsWith(`-${idPrefix}`));
  }
  if (matches.length === 0) throw new LeeboardError(`no entry matches '${idPrefix}'`, EXIT.UNKNOWN_ID);
  if (matches.length > 1) {
    const ids = matches.map((match) => match.id).sort();
    throw new LeeboardError(`'${idPrefix}' is ambiguous: ${ids.join(', ')}`, EXIT.UNKNOWN_ID);
  }
  const { scope, id } = matches[0]!;
  return parseEntry(readFileSync(join(scopeDir(home, scope), `${id}.md`), 'utf8'));
}
