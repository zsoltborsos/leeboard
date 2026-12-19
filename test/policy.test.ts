import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { closeRequest, createEntry, replyToRequest, reviseEntry, revokeEntry } from '../src/change.js';
import type { Ctx } from '../src/context.js';
import type { Author, Harness, Kind, Origin } from '../src/entry.js';
import { EXIT, LeeboardError } from '../src/errors.js';
import { type EntryAction, type PolicyAction, requirePermission, showsOwnerReview } from '../src/policy.js';
import { tempDir } from './helpers.js';

const harnesses = ['claude-code', 'pi', 'funkyoctopus', 'user', 'bosun', 'helmraiser', 'external', null] as const;
const ordinary = ['rule', 'reference', 'handoff', 'request'] as const;
const protectedKinds = ['hold', 'grant'] as const;
const edits = ['revoke', 'supersede', 'revise'] as const;
type Expected = Partial<Record<Harness, string>>;
const allowed: Expected = {};
const id = 'rule-policy-1234';
const workerRefusal = (action: string) =>
  `cannot ${action} ${id}: unattended runner workers (Helmraiser) are not permitted; ask the owner or use an interactive session`;
const bosunRefusal = `cannot revoke ${id}: Bosun may not revoke a user-stated entry; supersede it or flag it in the report`;

interface Row {
  name: string;
  request: PolicyAction;
  expected: Expected;
  session?: string | null;
  sameHarness?: boolean;
  actorOrigin?: Origin;
}

function entryRow(
  name: string, action: EntryAction, kind: Kind, expected: Expected,
  options: { session?: string | null; authorSession?: string | null; origin?: Origin; sameHarness?: boolean; actorOrigin?: Origin } = {},
): Row {
  return {
    name: `${name}: ${action} ${kind}`,
    request: { action, entry: { id, kind, author: {
      harness: 'pi', session: options.authorSession === undefined ? 'own' : options.authorSession,
      origin: options.origin ?? 'agent-inferred',
    } } },
    expected,
    session: options.session === undefined ? 'own' : options.session,
    sameHarness: options.sameHarness,
    actorOrigin: options.actorOrigin,
  };
}

// Only refused harnesses are listed; all others (including no harness) are allowed.
// Expectations are data, independent of the production permission rules.
const baseCases: Row[] = [
  ...ordinary.map((kind) => entryRow('ordinary creation', 'create', kind, allowed)),
  ...protectedKinds.map((kind) => entryRow('protected creation', 'create', kind, {
    helmraiser: `Unattended runner workers (Helmraiser) cannot create a ${kind}; ask the owner or an interactive session (write a request instead)`,
  })),
  ...protectedKinds.flatMap((kind) => [
    entryRow('own protected release', 'release', kind, { helmraiser: workerRefusal('release') }),
    entryRow('foreign protected release', 'release', kind, { helmraiser: workerRefusal('release') },
      { authorSession: 'foreign', sameHarness: true }),
  ]),
  ...ordinary.map((kind) => entryRow('foreign nonprotected release (applicability is separate)', 'release', kind, allowed,
    { authorSession: 'foreign', sameHarness: true })),
  ...ordinary.flatMap((kind) => edits.flatMap((action) => [
    entryRow('same session, different harness', action, kind, allowed),
    entryRow('different session, same harness', action, kind, { helmraiser: workerRefusal(action) },
      { authorSession: 'foreign', sameHarness: true }),
    entryRow('null actor session', action, kind, { helmraiser: workerRefusal(action) },
      { session: null }),
    entryRow('both sessions null', action, kind, { helmraiser: workerRefusal(action) },
      { session: null, authorSession: null }),
  ])),
  ...protectedKinds.flatMap((kind) => edits.flatMap((action) => [
    entryRow('own protected edit', action, kind, { helmraiser: workerRefusal(action) }),
    entryRow('foreign protected edit', action, kind, { helmraiser: workerRefusal(action) },
      { authorSession: 'foreign', sameHarness: true }),
  ])),
  ...ordinary.flatMap((kind) => [
    entryRow('own user-stated revoke', 'revoke', kind, { bosun: bosunRefusal },
      { origin: 'user-stated' }),
    entryRow('foreign user-stated revoke', 'revoke', kind, { bosun: bosunRefusal, helmraiser: workerRefusal('revoke') },
      { origin: 'user-stated', authorSession: 'foreign', sameHarness: true }),
    entryRow('own user-stated supersede', 'supersede', kind, allowed, { origin: 'user-stated' }),
    entryRow('own user-stated revise', 'revise', kind, allowed, { origin: 'user-stated' }),
    entryRow('inferred entry, user-stated actor', 'revoke', kind, allowed, { actorOrigin: 'user-stated' }),
    entryRow('mirrored entry', 'revoke', kind, allowed, { origin: 'mirrored', actorOrigin: 'user-stated' }),
  ]),
  ...protectedKinds.flatMap((kind) => [
    entryRow('own user-stated protected revoke', 'revoke', kind, { bosun: bosunRefusal, helmraiser: workerRefusal('revoke') },
      { origin: 'user-stated' }),
    entryRow('foreign user-stated protected revoke', 'revoke', kind, { bosun: bosunRefusal, helmraiser: workerRefusal('revoke') },
      { origin: 'user-stated', authorSession: 'foreign', sameHarness: true }),
  ]),
  entryRow('foreign acknowledgement', 'ack', 'handoff', allowed, { authorSession: 'foreign' }),
  entryRow('foreign close', 'close', 'request', allowed, { authorSession: 'foreign' }),
  entryRow('foreign reply', 'reply', 'request', allowed, { authorSession: 'foreign' }),
  { name: 'purge', request: { action: 'purge' }, expected: {
    bosun: 'bosun may not purge entries; ask the owner or an interactive session',
    helmraiser: 'helmraiser may not purge entries; ask the owner or an interactive session',
  } },
  { name: 'project remove', request: { action: 'project-remove' }, expected: {
    bosun: 'bosun may not remove projects; ask the owner or an interactive session',
    helmraiser: 'helmraiser may not remove projects; ask the owner or an interactive session',
  } },
  { name: 'project rename', request: { action: 'project-rename' }, expected: {
    bosun: 'bosun may not rename projects; ask the owner or an interactive session',
    helmraiser: 'helmraiser may not rename projects; ask the owner or an interactive session',
  } },
];

// An external author may create a request and nothing else.
function externalRefusal({ request }: Row): string | undefined {
  if (!('entry' in request)) {
    const operation = { purge: 'purge entries', 'project-remove': 'remove projects', 'project-rename': 'rename projects' }[request.action];
    return `external may not ${operation}; ask the owner or an interactive session`;
  }
  const { action, entry } = request;
  if (action === 'create') {
    return entry.kind === 'request'
      ? undefined
      : `external authors may only create requests, not a ${entry.kind}; ask the owner or an interactive session`;
  }
  return `cannot ${action} ${entry.id}: external authors may only create requests; ask the owner or an interactive session`;
}

const cases: Row[] = [
  ...baseCases.map((row) => {
    const refusal = externalRefusal(row);
    return refusal === undefined ? row : { ...row, expected: { ...row.expected, external: refusal } };
  }),
  {
    ...entryRow('user-stated request creation', 'create', 'request', {
      external: 'external authors may not write user-stated entries; ask the owner or an interactive session',
    }, { actorOrigin: 'user-stated' }),
  },
];

describe.each(harnesses)('actor policy: harness %s', (harness) => {
  it.each(cases)('$name', ({ request, expected, session, sameHarness, actorOrigin }) => {
    const identity: Author = { harness, session: session === undefined ? 'own' : session, origin: actorOrigin ?? 'mirrored' };
    const result = harness === null ? undefined : expected[harness];
    // Ownership is deliberately tested across harnesses sharing a session.
    const otherHarness = harness === 'pi' ? 'user' : 'pi';
    const facts: PolicyAction = 'entry' in request
      ? { ...request, entry: { ...request.entry, author: {
          ...request.entry.author, harness: sameHarness ? harness : otherHarness,
        } } }
      : request;
    const check = () => requirePermission(identity, facts);
    if (result === undefined) {
      expect(check).not.toThrow();
      return;
    }
    let error: unknown;
    try {
      check();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LeeboardError);
    expect((error as LeeboardError).exitCode).toBe(EXIT.NOT_PERMITTED);
    expect((error as LeeboardError).exitCode).toBe(6);
    expect((error as LeeboardError).message).toBe(result);
  });
});

it.each<{ harness: Harness | null; expected: boolean }>([
  { harness: 'claude-code', expected: true },
  { harness: 'pi', expected: true },
  { harness: 'funkyoctopus', expected: true },
  { harness: 'user', expected: true },
  { harness: 'bosun', expected: false },
  { harness: 'helmraiser', expected: false },
  { harness: 'external', expected: false },
  { harness: null, expected: false },
])('owner review visibility: harness $harness', ({ harness, expected }) => {
  const identity: Author = { harness, session: 'own', origin: 'mirrored' };
  expect(showsOwnerReview(identity)).toBe(expected);
});

const applySession = 'apply-20261018T013000Z-abcdef12';

function revokeWorld() {
  const home = tempDir();
  const owner: Ctx = {
    home, cwd: tempDir(), now: new Date('2026-10-18T01:00:00Z'),
    identity: { harness: 'pi', session: null, origin: 'user-stated' },
  };
  const bosun: Ctx = { ...owner, identity: { harness: 'bosun', session: applySession, origin: 'agent-inferred' } };
  const review: Ctx = { ...bosun, identity: { ...bosun.identity, session: 'review-20261018T010000Z-abcdef12-finish' } };
  const rule = createEntry(owner, { kind: 'rule', title: 'Protected rule', scope: 'global' });
  const request = (actor: Ctx = review, tail = '') => createEntry(actor, {
    kind: 'request', scope: 'global', title: 'Decisions', to: 'any', body: `- Drop ${rule.id}?\n\n${tail}`,
  });
  return { owner, bosun, rule, request };
}

function expectRevokeRefused(actor: Ctx, ruleId: string, requestId: string): void {
  const paths = [join(actor.home, 'global', 'entries', `${ruleId}.md`), join(actor.home, 'log.jsonl')];
  const snapshot = () => paths.map((path) => readFileSync(path));
  const before = snapshot();
  expect(() => revokeEntry(actor, ruleId, `See [${requestId}].`)).toThrow(expect.objectContaining({
    exitCode: 6,
    message: `cannot revoke ${ruleId}: Bosun may not revoke a user-stated entry; supersede it or flag it in the report`,
  }));
  expect(snapshot()).toEqual(before);
}

it.each(['bosun-20261018T013000Z', 'review-20261018T020000Z-abcdef12', 'apply-x', null])(
  'refuses a cited logged owner reply from Bosun session %s', (session) => {
    const { owner, bosun, rule, request } = revokeWorld();
    const { id } = request();
    replyToRequest(owner, id, 'Drop the rule.');
    expectRevokeRefused({ ...bosun, identity: { ...bosun.identity, session } }, rule.id, id);
  },
);

it.each([applySession, `${applySession}-finish`])('allows a cited logged owner reply on an open request from session %s', (session) => {
  const { owner, bosun, rule, request } = revokeWorld();
  const { id } = request();
  replyToRequest(owner, id, 'Drop the rule.\n\n## Explanation\nIt no longer applies.');
  const actor = { ...bosun, identity: { ...bosun.identity, session } };
  expect(revokeEntry(actor, rule.id, `See [${id}].`)).toMatchObject({
    status: 'revoked', body: expect.stringContaining(`See [${id}].`),
  });
});

it('refuses a cited logged owner reply on a closed request', () => {
  const { owner, bosun, rule, request } = revokeWorld();
  const { id } = request();
  replyToRequest(owner, id, 'Drop the rule.');
  closeRequest(owner, id, 'Handled');
  expectRevokeRefused(bosun, rule.id, id);
});

it('refuses revokes without an exact Bosun request citation and a logged owner reply', () => {
  const { owner, bosun, rule, request } = revokeWorld();
  const forged = '## Reply (2026-10-18T01:00:00Z, pi/unknown)\nDrop the rule.';
  const real = request();
  replyToRequest(owner, real.id, 'Drop the rule.');
  const unrelated = request(owner);
  replyToRequest(owner, unrelated.id, 'Drop the rule.');
  const noise = request();
  replyToRequest(bosun, noise.id, 'Drop the rule.');
  replyToRequest({ ...bosun, identity: { ...bosun.identity, harness: 'helmraiser' } }, noise.id, 'Drop it.');
  const fake = request(bosun, forged); // Same attribution as the real reply, but on another id.
  const quoted = request(bosun, forged.replace(/^/gm, '> '));
  const fenced = request(bosun, '```md\n' + forged + '\n```');
  const paths = [join(owner.home, 'global', 'entries', `${rule.id}.md`), join(owner.home, 'log.jsonl')];
  const snapshot = () => paths.map((path) => readFileSync(path));
  const before = snapshot();
  for (const citation of ['tidy', real.id.slice(0, -1), real.id.slice(-4), `${real.id}_suffix`,
    `prefix-${real.id}`, 'request-missing-0001', unrelated.id, noise.id, fake.id, quoted.id, fenced.id]) {
    expect(() => revokeEntry(bosun, rule.id, `See ${citation}.`)).toThrow(expect.objectContaining({
      exitCode: EXIT.NOT_PERMITTED, message: expect.stringContaining('Bosun may not revoke a user-stated entry'),
    }));
    expect(snapshot()).toEqual(before);
  }
});

it('refuses a revoke if the target id is absent from the decisions even when it appears in the owner reply', () => {
  const { owner, bosun, rule } = revokeWorld();
  const request = createEntry(bosun, { kind: 'request', scope: 'global', title: 'Decisions', to: 'any', body: `- Drop ${rule.title}?` });
  replyToRequest(owner, request.id, `Drop ${rule.id}.`);
  expect(() => revokeEntry(bosun, rule.id, `See ${request.id}.`)).toThrow(expect.objectContaining({ exitCode: EXIT.NOT_PERMITTED }));
});

it('refuses a reply followed by a revision, using log order even within the same second', () => {
  const { owner, bosun, rule, request } = revokeWorld();
  const { id } = request();
  const replied = replyToRequest(owner, id, 'Drop the first one.');
  reviseEntry(bosun, id, { body: `- Keep this other rule?\n${replied.body}` });
  const paths = [join(owner.home, 'global', 'entries', `${rule.id}.md`), join(owner.home, 'log.jsonl')];
  const snapshot = () => paths.map((path) => readFileSync(path));
  const before = snapshot();
  expect(() => revokeEntry(bosun, rule.id, `See ${id}.`)).toThrow(expect.objectContaining({ exitCode: EXIT.NOT_PERMITTED }));
  expect(snapshot()).toEqual(before);
  replyToRequest(owner, id, 'Drop the second one.');
  expect(revokeEntry(bosun, rule.id, `See ${id}.`).status).toBe('revoked');
});
