import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ackHandoff,
  changeStore,
  closeRequest,
  createEntry,
  expireLapsed,
  type NewEntry,
  readSection,
  releaseHold,
  replyToRequest,
  reviseEntry,
  revokeEntry,
  type StoreChange,
  supersedeEntry,
} from '../src/change.js';
import type { Ctx } from '../src/context.js';
import { type Entry, type Harness, KINDS, type Kind, kindOfId, makeId, type Origin, serializeEntry } from '../src/entry.js';
import { EXIT, LeeboardError } from '../src/errors.js';
import type { LogEvent } from '../src/log.js';
import { findEntry, scopeDir } from '../src/store.js';
import { tempDir } from './helpers.js';

const NOW = new Date('2026-10-18T09:00:00Z');

describe('changeStore', () => {
  function setup() {
    const home = tempDir();
    const ctx: Ctx = { home, cwd: home, now: NOW, identity: { harness: 'pi', session: 'B', origin: 'agent-inferred' } };
    const entry = createEntry(ctx, { kind: 'rule', title: 'A rule', scope: 'global', body: 'Start here.' });
    const entryPath = join(scopeDir(home, entry.scope), `${entry.id}.md`);
    return { home, ctx, entry, entryPath, logPath: join(home, 'log.jsonl') };
  }

  function expectAppended(logPath: string, before: Buffer, entry: Entry, event: LogEvent) {
    const line = JSON.stringify({
      ts: '2026-10-18T09:00:00Z', id: entry.id, kind: entry.kind, scope: entry.scope,
      event, status: entry.status, harness: 'pi', session: 'B',
    });
    expect(readFileSync(logPath)).toEqual(Buffer.concat([before, Buffer.from(line + '\n')]));
  }

  describe.each(['bosun', 'helmraiser'] as const)('%s', (harness) => {
    it.each([
      ['purge', 'purge entries'],
      ['project-rename', 'rename projects'],
      ['project-remove', 'remove projects'],
    ] as const)('refuses %s before acquiring the lock or writing', (action, operation) => {
      const { home, ctx, entry, entryPath, logPath } = setup();
      const beforeEntry = readFileSync(entryPath);
      const beforeLog = readFileSync(logPath);
      const actor = { ...ctx, identity: { ...ctx.identity, harness } };
      const change = vi.fn((store: StoreChange) => store.remove(entry));

      expect(() => changeStore(actor, change, { ownerAction: action })).toThrow(expect.objectContaining({
        exitCode: EXIT.NOT_PERMITTED,
        message: `${harness} may not ${operation}; ask the owner or an interactive session`,
      }));
      expect(change).not.toHaveBeenCalled();
      expect(readFileSync(entryPath)).toEqual(beforeEntry);
      expect(readFileSync(logPath)).toEqual(beforeLog);
      expect(existsSync(join(home, 'state'))).toBe(false);
    });
  });

  it('saves the entry and appends exactly one log line', () => {
    const { ctx, entry, entryPath, logPath } = setup();
    const before = readFileSync(logPath);
    const updated = changeStore(ctx, (store) => {
      const updated = { ...store.find(entry.id), body: 'Updated body.\n' };
      store.save(updated, 'updated');
      return updated;
    });

    expect(updated).toEqual({ ...entry, body: 'Updated body.\n' });
    expect(readFileSync(entryPath, 'utf8')).toBe(serializeEntry(updated));
    expectAppended(logPath, before, updated, 'updated');
  });

  it('removes the entry and its revision history and appends one purged line', () => {
    const { home, ctx, entry, entryPath, logPath } = setup();
    const revised = reviseEntry(ctx, entry.id, { title: 'A revised rule' });
    const historyPath = join(home, 'revisions', `${entry.id}.jsonl`);
    expect(existsSync(historyPath)).toBe(true);
    const before = readFileSync(logPath);

    changeStore(ctx, (store) => store.remove(store.find(entry.id)), { ownerAction: 'purge' });

    expect(existsSync(entryPath)).toBe(false);
    expect(existsSync(historyPath)).toBe(false);
    expectAppended(logPath, before, revised, 'purged');
  });

  it('moves an entry to its new scope when previousScope is supplied', () => {
    const { home, ctx, entry, entryPath, logPath } = setup();
    const before = readFileSync(logPath);
    const moved = { ...entry, scope: 'machine' };

    changeStore(ctx, (store) => store.save(moved, 'updated', { previousScope: 'global' }));

    expect(existsSync(entryPath)).toBe(false);
    expect(readFileSync(join(scopeDir(home, moved.scope), `${entry.id}.md`), 'utf8')).toBe(serializeEntry(moved));
    expectAppended(logPath, before, moved, 'updated');
  });
});

describe('expireLapsed', () => {
  it.each([
    { mode: 'dry run', dryRun: true },
    { mode: 'live run', dryRun: false },
  ])('$mode returns an expired copy without changing its input', ({ dryRun }) => {
    const home = tempDir();
    const ctx: Ctx = { home, cwd: home, now: NOW, identity: { harness: 'bosun', session: 'B', origin: 'agent-inferred' } };
    const entry = createEntry(ctx, { kind: 'rule', title: 'Original wording', scope: 'global', until: '2026-10-18T10:00:00Z' });
    const before = structuredClone(entry);
    // Live expiry re-reads the entry under the lock; the caller's snapshot must stay untouched.
    const revised = reviseEntry(ctx, entry.id, { title: 'Revised wording' });

    const result = expireLapsed({ ...ctx, now: new Date('2026-10-18T11:00:00Z') }, entry, { dryRun });

    expect(entry).toStrictEqual(before);
    expect(result.expired).toBe(true);
    expect(result.entry).not.toBe(entry);
    expect(result.entry).toMatchObject({ status: 'expired', title: dryRun ? 'Original wording' : 'Revised wording' });
    expect(findEntry(home, entry.id)).toEqual(dryRun ? revised : result.entry);
  });
});

describe('makeId', () => {
  it('is <kind>-<slug>-<suffix>', () => {
    expect(makeId('hold', 'Helmraiser: no runs!', '00ab')).toBe('hold-helmraiser-no-runs-00ab');
  });

  it('slugs the title: lowercase, non-alphanumerics to dashes, trimmed', () => {
    expect(makeId('rule', '  No Helmraiser runs: Webshop prod tunnel open!  ', '00ab')).toBe(
      'rule-no-helmraiser-runs-webshop-prod-tunnel-o-00ab',
    );
  });

  it('keeps at most 40 slug characters and does not end the slug on a dash', () => {
    // The 40th character of the full slug is the dash after "into".
    expect(makeId('rule', 'Set pipefail before chaining tests into git commit', '00ab')).toBe(
      'rule-set-pipefail-before-chaining-tests-into-00ab',
    );
    expect(makeId('rule', 'x'.repeat(60), '00ab')).toBe(`rule-${'x'.repeat(40)}-00ab`);
  });

  it('defaults to a random 4 hex suffix', () => {
    expect(makeId('rule', 'Use pipefail')).toMatch(/^rule-use-pipefail-[0-9a-f]{4}$/);

    const home = tempDir();
    const ctx: Ctx = { home, cwd: home, now: NOW, identity: { harness: 'pi', session: 'B', origin: 'agent-inferred' } };
    const first = createEntry(ctx, { kind: 'rule', title: 'Use pipefail', scope: 'global', body: 'First rule body.' });
    const second = createEntry(ctx, { kind: 'rule', title: 'Use pipefail', scope: 'global', body: 'Second rule body.' });

    expect(first.id).not.toBe(second.id);
    expect(findEntry(home, first.id).body).toBe('First rule body.\n');
    expect(findEntry(home, second.id).body).toBe('Second rule body.\n');
  });

  it('uses entry when the title has no ASCII slug', () => {
    expect(makeId('rule', '日本語', '00ab')).toBe('rule-entry-00ab');
  });
});

describe('kindOfId', () => {
  it.each(KINDS)('reads %s back from an id made for it', (kind) => {
    expect(kindOfId(makeId(kind, 'Some title'))).toBe(kind);
  });

  it.each(['note-x-0001', 'holder-x-0001', 'hold', 'Hold-x-0001', ''])('is null for %j', (id) => {
    expect(kindOfId(id)).toBeNull();
  });
});

type Action = 'create' | 'release' | 'ack' | 'close' | 'reply' | 'revoke' | 'supersede';

const fields: Record<Kind, NewEntry> = {
  rule: { kind: 'rule', title: 'A rule' },
  grant: { kind: 'grant', title: 'A grant', holder: 'x' },
  hold: { kind: 'hold', title: 'A hold', release: 'r' },
  reference: { kind: 'reference', title: 'A reference' },
  handoff: { kind: 'handoff', title: 'A handoff', to: 'any' },
  request: { kind: 'request', title: 'A request', to: 'any' },
};

/**
 * `actor` (session W) makes `action` on a fresh `kind` entry written by session `W` (own)
 * or `A` (other) with `origin`. Returns the exit code: 0 when the change was allowed.
 */
function attempt(actor: Harness | null, action: Action, kind: Kind, owner: 'own' | 'other', origin: Origin = 'agent-inferred'): number {
  const home = tempDir();
  const ctx = (harness: Harness | null, session: string, as: Origin): Ctx => ({
    home, cwd: tempDir('lb-cwd-'), now: NOW, identity: { harness, session, origin: as },
  });
  const author = ctx('claude-code', owner === 'own' ? 'W' : 'A', origin);
  const worker = ctx(actor, 'W', 'agent-inferred');
  try {
    if (action === 'create') {
      createEntry(worker, { scope: 'global', ...fields[kind] });
      return 0;
    }
    const id = createEntry(author, { scope: 'global', ...fields[kind] }).id;
    if (action === 'release') releaseHold(worker, id);
    if (action === 'ack') ackHandoff(worker, id);
    if (action === 'close') closeRequest(worker, id);
    if (action === 'reply') replyToRequest(worker, id, 'ok');
    if (action === 'revoke') revokeEntry(worker, id, 'why');
    if (action === 'supersede') supersedeEntry(worker, id, createEntry(author, { scope: 'global', ...fields.rule }).id);
    return 0;
  } catch (error) {
    if (!(error instanceof LeeboardError)) throw error;
    return error.exitCode;
  }
}

describe('permission matrix', () => {
  const ALLOWED = 0;
  const REFUSED = 6;
  it.each([
    // Unattended runners (Helmraiser): no creating or touching holds and grants;
    // only their own entries to revoke or supersede.
    ['helmraiser', 'create', 'hold', 'own', 'agent-inferred', REFUSED],
    ['helmraiser', 'create', 'grant', 'own', 'agent-inferred', REFUSED],
    ['helmraiser', 'create', 'rule', 'own', 'agent-inferred', ALLOWED],
    ['helmraiser', 'create', 'request', 'own', 'agent-inferred', ALLOWED],
    ['helmraiser', 'release', 'hold', 'own', 'agent-inferred', REFUSED],
    ['helmraiser', 'release', 'hold', 'other', 'agent-inferred', REFUSED],
    ['helmraiser', 'revoke', 'rule', 'own', 'agent-inferred', ALLOWED],
    ['helmraiser', 'revoke', 'rule', 'other', 'agent-inferred', REFUSED],
    ['helmraiser', 'revoke', 'hold', 'own', 'agent-inferred', REFUSED],
    ['helmraiser', 'revoke', 'grant', 'own', 'agent-inferred', REFUSED],
    ['helmraiser', 'supersede', 'reference', 'own', 'agent-inferred', ALLOWED],
    ['helmraiser', 'supersede', 'reference', 'other', 'agent-inferred', REFUSED],
    ['helmraiser', 'supersede', 'grant', 'own', 'agent-inferred', REFUSED],
    ['helmraiser', 'ack', 'handoff', 'other', 'agent-inferred', ALLOWED],
    ['helmraiser', 'close', 'request', 'other', 'agent-inferred', ALLOWED],
    ['helmraiser', 'reply', 'request', 'other', 'agent-inferred', ALLOWED],
    // Bosun: may not revoke the owner's words, may supersede them.
    ['bosun', 'revoke', 'rule', 'other', 'user-stated', REFUSED],
    ['bosun', 'revoke', 'rule', 'other', 'agent-inferred', ALLOWED],
    ['bosun', 'revoke', 'rule', 'other', 'mirrored', ALLOWED],
    ['bosun', 'supersede', 'rule', 'other', 'user-stated', ALLOWED],
    ['bosun', 'create', 'hold', 'own', 'agent-inferred', ALLOWED],
    ['bosun', 'release', 'hold', 'other', 'user-stated', ALLOWED],
    // Everyone else is unrestricted.
    ['pi', 'revoke', 'rule', 'other', 'user-stated', ALLOWED],
    ['pi', 'release', 'hold', 'other', 'user-stated', ALLOWED],
    ['pi', 'create', 'grant', 'own', 'agent-inferred', ALLOWED],
    ['claude-code', 'revoke', 'grant', 'other', 'user-stated', ALLOWED],
    ['user', 'supersede', 'hold', 'other', 'user-stated', ALLOWED],
    [null, 'revoke', 'hold', 'other', 'user-stated', ALLOWED],
  ] as const)('%s %s on a %s (%s, %s) exits %i', (actor, action, kind, owner, origin, expected) => {
    expect(attempt(actor, action, kind, owner, origin)).toBe(expected);
  });
});

describe('ack and close outcome notes', () => {
  describe.each([
    ['handoff', ackHandoff, 'Acknowledged'],
    ['request', closeRequest, 'Closed'],
  ] as const)('%s', (kind, finish, heading) => {
    function setup() {
      const home = tempDir();
      const ctx: Ctx = { home, cwd: tempDir('lb-cwd-'), now: NOW, identity: { harness: 'pi', session: 'B', origin: 'agent-inferred' } };
      const entry = createEntry(ctx, { kind, title: 'An outcome', scope: 'global', to: 'any', body: 'Start here.' });
      return { home, ctx, entry };
    }

    it('appends the trimmed note in a dated, attributed section', () => {
      const { home, ctx, entry } = setup();
      finish(ctx, entry.id, '  Done in #929.\n');
      const done = findEntry(home, entry.id);
      expect(done.status).toBe('done');
      expect(done.body).toBe(`Start here.\n\n## ${heading} (2026-10-18T09:00:00Z, pi/B)\nDone in #929.\n`);
    });

    it.each([undefined, ' \t\n'])('leaves the body unchanged with note %j', (note) => {
      const { home, ctx, entry } = setup();
      if (note === undefined) finish(ctx, entry.id);
      else finish(ctx, entry.id, note);
      const done = findEntry(home, entry.id);
      expect(done.status).toBe('done');
      expect(done.body).toBe(entry.body);
    });

    it('refuses a credential-like note without changing the entry or log', () => {
      const { home, ctx, entry } = setup();
      const entryPath = join(scopeDir(home, entry.scope), `${entry.id}.md`);
      const logPath = join(home, 'log.jsonl');
      const beforeEntry = readFileSync(entryPath);
      const beforeLog = readFileSync(logPath);
      expect(() => finish(ctx, entry.id, 'token ghp_' + 'a1b2c3d4e5'.repeat(3))).toThrow(
        expect.objectContaining({ exitCode: EXIT.CREDENTIAL, message: 'credential-like text in note; nothing was written' }),
      );
      expect(readFileSync(entryPath)).toEqual(beforeEntry);
      expect(readFileSync(logPath)).toEqual(beforeLog);
    });
  });
});

describe('readSection', () => {
  function setup() {
    const home = tempDir();
    const ctx: Ctx = { home, cwd: tempDir('lb-cwd-'), now: NOW, identity: { harness: 'pi', session: 'B', origin: 'agent-inferred' } };
    return { home, ctx };
  }

  it('reads back a multi-line Revoked reason followed by another section', () => {
    const { home, ctx } = setup();
    const reason = 'Owner: no longer wanted.\nSee the review.\n\nThird line after a gap.';
    const revoked = revokeEntry(ctx, createEntry(ctx, { scope: 'global', kind: 'rule', title: 'Old', body: 'Why.' }).id, `  ${reason}\n`);
    expect(readSection(revoked.body, 'Revoked')).toBe(reason);

    // A second writer-made section after it: reuse that body for a request, then reply.
    const request = createEntry(ctx, { scope: 'global', kind: 'request', title: 'Q', to: 'any', body: revoked.body });
    const replied = replyToRequest(ctx, request.id, 'First.\nSecond.');
    expect(findEntry(home, request.id).body).toBe(
      `Why.\n\n## Revoked (2026-10-18T09:00:00Z, pi/B)\n${reason}\n\n## Reply (2026-10-18T09:00:00Z, pi/B)\nFirst.\nSecond.\n`,
    );
    expect(readSection(replied.body, 'Revoked')).toBe(reason);
    expect(readSection(replied.body, 'Reply')).toBe('First.\nSecond.');
  });

  it('reads an empty section as empty text and a missing one as null', () => {
    expect(readSection('## Expired (2026-10-18T09:00:00Z, bosun)\n', 'Expired')).toBe('');
    expect(readSection('Body only.\n', 'Revoked')).toBeNull();
    expect(readSection('Mentions ## Revoked (x) inline.\n', 'Revoked')).toBeNull();
  });
});
