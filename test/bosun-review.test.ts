import * as childProcess from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { type Entry, summarize } from '../src/entry.js';
import { APPLY_PROMPT_TEMPLATE, parseApplyReport, renderApplyPrompt } from '../src/bosun/apply-prompt.js';
import { parseDecisions, readLatestFullReviewSections, renderReviewPrompt, REVIEW_PROMPT_TEMPLATE } from '../src/bosun/review-prompt.js';
import { finishApplyReplies, finishOwnerReview, readOpenDecisionsRequest, readPendingOwnerReplies } from '../src/bosun/owner-decisions.js';
import { closeRequest, createEntry, replyToRequest, reviseEntry } from '../src/change.js';
import { reviewDetails } from '../src/commands/review.js';
import type { Ctx } from '../src/context.js';
import * as log from '../src/log.js';
import { logSize, readLogSince, readReviewCursor, writeReviewCursor } from '../src/log.js';
import * as store from '../src/store.js';
import { findEntry, readRevision, scopeDir, writeEntry } from '../src/store.js';
import { CLI, fakeRunnerBin, lb, requireBuild, sampleEntry, tempDir } from './helpers.js';

vi.mock(import('node:child_process'), { spy: true });

function world() {
  const home = tempDir();
  const owner: Ctx = {
    home, cwd: tempDir(), now: new Date(), identity: { harness: 'pi', session: 'owner', origin: 'user-stated' },
  };
  const finish: Ctx = {
    ...owner, identity: { harness: 'bosun', session: 'review-20261018T000000Z-abcdef12-finish', origin: 'agent-inferred' },
  };
  return { home, owner, finish, pointer: join(home, 'state', 'bosun', 'owner-review.json') };
}

describe('review prompt and decisions', () => {
  it('uses just the selected sections of the last clean full report, ignoring fenced headings', () => {
    const home = tempDir();
    const dir = join(home, 'state', 'bosun');
    const runId = 'bosun-20261018T000000Z';
    const newer = 'bosun-20261019T000000Z';
    mkdirSync(join(dir, runId), { recursive: true });
    mkdirSync(join(dir, newer));
    writeFileSync(join(dir, runId, 'report.md'), [
      '## Mirrored', 'Not review context', '~~~markdown', '## Contradictions for the owner', '~~~',
      '## Contradictions for the owner', '- A real contradiction', '```', '## Left alone with doubt', '```',
      '## Left alone with doubt', '- A real doubt', '# Appendix', 'Not review context',
    ].join('\r\n'));
    writeFileSync(join(dir, newer, 'report.md'), '## Contradictions for the owner\nWrong run\n');
    expect(readLatestFullReviewSections(home)).toEqual({});
    const point = (id: string) => writeFileSync(join(dir, 'last-clean.json'), JSON.stringify({ runId: id, logOffset: 42 }));
    point(runId);
    expect(readLatestFullReviewSections(home)).toEqual({
      contradictions: '- A real contradiction\n```\n## Left alone with doubt\n```', doubts: '- A real doubt',
    });
    for (const invalid of ['../' + runId, 'bosun-20261020T000000Z', 'review-20261018T000000Z-12345678']) {
      point(invalid);
      expect(readLatestFullReviewSections(home)).toEqual({});
    }
  });

  it('appends fenced evidence, including both replies, to the shipped template', () => {
    const template = readFileSync(REVIEW_PROMPT_TEMPLATE, 'utf8');
    const evidence = {
      runId: 'review-20261018T000000Z-abcdef12', today: '2026-10-18', digest: '## New\n- [rule-sample-0001] A rule',
      full: { contradictions: 'Opposing rules', doubts: 'A doubt with ``` ticks' },
      staleHolds: [{ entry: { ...sampleEntry({ id: 'hold-sample-0001', kind: 'hold', title: 'Wait', release: 'Test passes' }) }, untouchedDays: 9 }],
      request: sampleEntry({ id: 'request-sample-0001', kind: 'request', title: 'Owner decisions (1)', to: 'project:leeboard',
        body: '- What next?\n\n## Reply (2026-10-18T01:00:00Z, pi/a)\nFirst\n\n## Reply (2026-10-18T02:00:00Z, pi/a)\nSecond\n' }),
    };
    const prompt = renderReviewPrompt(template, evidence);
    expect(prompt.startsWith(template.trimEnd())).toBe(true);
    for (const text of [evidence.runId, evidence.today, evidence.digest, 'Opposing rules',
      'hold-sample-0001', 'Wait', '9 days', 'Test passes', evidence.request.id, evidence.request.title,
      evidence.request.to!, evidence.request.body]) expect(prompt).toContain(text);
    expect(prompt).toContain('````markdown\nA doubt with ``` ticks\n````');
    expect(renderReviewPrompt(template, { ...evidence, digest: '', full: {}, staleHolds: [], request: null }))
      .toContain('## Open decisions request\n\nnone\n');
  });

  it('finds explicit none outside fences and stops at the next top-level heading', () => {
    expect(parseDecisions('```md\r\n## Decisions\r\n- not real\r\n```\r\n## Decisions\r\n\r\nnone\r\n# Appendix\r\nText'))
      .toEqual({ questions: [], omitted: 0 });
  });

  it('retains the first five one-line bullets and counts omitted ones', () => {
    expect(parseDecisions('## Decisions\n- One?\n* Two?\n\n+ Three?\n- Four?\n- Five?\n- Six?\n- Seven?\n## Other\n- Not a decision'))
      .toEqual({ questions: ['One?', 'Two?', 'Three?', 'Four?', 'Five?'], omitted: 2 });
  });

  it.each([
    '', '### Decisions\nnone', '~~~\n## Decisions\nnone\n~~~', '## Decisions\n', '## Decisions\nnone\n- Mixed',
    '## Decisions\n - Nested?', '## Decisions\n-  ', '## Decisions\n1. Numbered?', '## Decisions\n- First line\nSecond line',
    '## Decisions\nnone\n## Other\n## Decisions\nnone', '## Decisions\n```\n- Quoted?\n```',
  ])('rejects malformed decisions: %j', (report) => {
    expect(parseDecisions(report)).toBeNull();
  });
});

describe('apply prompt and report', () => {
  it('numbers the decisions and includes only their named entries and the new eligible replies', () => {
    const hold = sampleEntry({ id: 'hold-wait-1000', kind: 'hold', title: 'Wait', release: 'Checks pass' });
    const rule = sampleEntry({ id: 'rule-blue-2000', title: 'Use the blue widget', body: '```\nLook here\n```' });
    const exact = sampleEntry({ id: 'rule-tone-3000', title: 'Quiet hours' });
    const unrelated = sampleEntry({ id: 'rule-noise-4000', title: 'Another thing' });
    const ambiguous = sampleEntry({ id: 'rule-duplicate-5000', title: 'Wait' });
    const decisions = `- Keep ${hold.id}?\n- Keep or drop the blue widget rule?\n- Change QUIET HOURS?\n- Keep Wait?\n- Drop rule-missing-1234?\n\n1 more question is in the run report.`;
    const request = sampleEntry({ id: 'request-owner-decisions-6000', kind: 'request', to: 'any', body: decisions + '\nOld reply text' });
    const template = readFileSync(APPLY_PROMPT_TEMPLATE, 'utf8');
    const { prompt, questionCount } = renderApplyPrompt(template, { request, decisions, replies: [
      { timestamp: '2026-10-18T01:02:03Z', ordinal: 1, harness: 'user', session: 'user', text: 'Keep the first' },
      { timestamp: '2026-10-18T01:02:03Z', ordinal: 2, harness: 'pi', session: 'owner', text: 'Drop the second' },
    ] }, [hold, rule, exact, unrelated, ambiguous]);
    expect(questionCount).toBe(5);
    expect(prompt.startsWith(template.trimEnd())).toBe(true);
    for (const text of [request.id, hold.id, 'Checks pass', '2. Keep or drop the blue widget rule?', rule.id, exact.id,
      '````markdown', 'Decision target: ambiguous entry', 'rule-missing-1234: no matching entry']) expect(prompt).toContain(text);
    expect(prompt.indexOf('Keep the first')).toBeLessThan(prompt.indexOf('Drop the second'));
    for (const text of [unrelated.id, ambiguous.id, 'Old reply text', '6.']) expect(prompt).not.toContain(text);
  });

  it('distinguishes mixed, complete and unconfirmed reports', () => {
    expect(parseApplyReport('## Applied\n- 1: Kept the hold\n\n## Unclear\n- 2: Which rule?', 2)).toEqual({
      appliedText: '- 1: Kept the hold', unclearText: '- 2: Which rule?', applied: true, allApplied: false,
    });
    const complete = '~~~\n## Applied\nnone\n~~~\n## Applied\n- 1: Kept it\n- 2: Dropped it\n## Unclear\nnone';
    expect(parseApplyReport(complete, 2)).toMatchObject({ applied: true, allApplied: true });
    expect(parseApplyReport(complete, 3)).toBeNull();
    expect(parseApplyReport('## Applied\nnone\n## Unclear\nnone', 1)).toMatchObject({ empty: true, applied: false, allApplied: false });
    expect(parseApplyReport('  Applied.\n', 1)).toMatchObject({ appliedText: 'none', unclearText: expect.stringContaining('> Applied.'),
      applied: false, allApplied: false });
    expect(parseApplyReport('## Applied\nnone\n## Unclear\n- 1: Which rule?', 1)).toMatchObject({ applied: false, allApplied: false });
  });

  it.each([
    'Applied it.', 'Applied.\nMore detail', '## Applied\nnone', '## Applied\n\n## Unclear\nnone',
    '```\n## Applied\n- 1: Kept it\n```\n## Unclear\nnone', '## Applied\nnone\n## Applied\nnone\n## Unclear\nnone',
    '## Applied\nnone\n## Unclear\nnone\n## Unclear\nnone', '## Applied\n- 1: Kept\n## Unclear\n- 1: Unknown',
    '## Applied\n- 3: Out of range\n## Unclear\nnone', '## Applied\n    - 1: Indented\n## Unclear\nnone',
    '## Applied\n- 1:   \n## Unclear\nnone', '## Applied\nnone\n- 1: Changed\n## Unclear\nnone',
  ])('rejects malformed apply reports: %j', (report) => {
    expect(parseApplyReport(report, 2)).toBeNull();
  });
});

const none = { questions: [], omitted: 0 };
const ask = (...questions: string[]) => ({ questions, omitted: 0 });

describe('deterministic finish', () => {
  it('creates one managed request, skips identical delivery and leaves a later cursor alone', () => {
    const { home, owner, finish, pointer } = world();
    createEntry(owner, { kind: 'rule', title: 'A rule' });
    const cutoff = logSize(home);
    const decisions = ask('Keep the rule?');
    const result = finishOwnerReview(finish, 'project:leeboard', decisions, cutoff);
    expect(result).toEqual({ requestId: expect.any(String), requestChanged: true });
    const id = result.requestId!;
    expect(findEntry(home, id)).toMatchObject({
      kind: 'request', scope: 'global', to: 'project:leeboard', status: 'active', author: finish.identity,
      title: 'Owner decisions (1)', body: '- Keep the rule?\n',
    });
    expect(JSON.parse(readFileSync(pointer, 'utf8'))).toEqual({ requestId: id, cutoff });
    expect(readReviewCursor(home)).toBe(cutoff);
    expect(readLogSince(home, cutoff).lines).toMatchObject([{ id, event: 'created' }]);
    const seen = logSize(home);
    writeReviewCursor(home, seen);
    expect(finishOwnerReview(finish, 'any', decisions, cutoff)).toEqual({ requestId: id, requestChanged: false });
    expect(logSize(home)).toBe(seen);
    expect(readReviewCursor(home)).toBe(seen);
  });

  it('does not let an older finish with no decisions close a newer request or change the cursor', () => {
    const { home, finish, pointer } = world();
    const { requestId: id } = finishOwnerReview(finish, 'any', ask('Newer question?'), 200);
    const request = findEntry(home, id!);
    const files = [join(scopeDir(home, request.scope), `${id}.md`), pointer, join(home, 'state', 'review.json')];
    const snapshot = () => files.map((path) => readFileSync(path));
    const before = snapshot();
    const newerEnd = logSize(home);
    expect(finishOwnerReview(finish, 'any', none, 100)).toEqual({ requestId: id, requestChanged: false, superseded: true });
    expect(findEntry(home, id!)).toEqual(request);
    expect(request.status).toBe('active');
    expect(snapshot()).toEqual(before);
    expect(readReviewCursor(home)).toBe(200);
    expect(logSize(home)).toBe(newerEnd);
  });

  it('retains the backlog when pending replies block new questions, then delivers after consumption', () => {
    const { home, owner, finish, pointer } = world();
    createEntry(owner, { kind: 'rule', scope: 'global', title: 'Previously seen rule' });
    const before = logSize(home);
    const { requestId: id } = finishOwnerReview(finish, 'any', ask('First question?'), before);
    const timestamp = '2026-10-18T01:00:00Z';
    const replier = { ...owner, now: new Date(timestamp) };
    replyToRequest(replier, id!, 'First reply\n\nA second paragraph');
    const lastAppliedReply = { timestamp, ordinal: 1 };
    writeFileSync(pointer, JSON.stringify({ requestId: id, cutoff: before, lastAppliedReply }));
    const rule = createEntry(owner, { kind: 'rule', scope: 'global', title: 'New rule' });
    const cutoff = logSize(home);
    const current = replyToRequest(replier, id!, 'Late reply');
    const inDigest = () => reviewDetails(owner, { peek: true }).new.some(({ id }) => id === rule.id);
    expect(inDigest()).toBe(true);

    const next = ask('New question?', 'Another?');
    expect(finishOwnerReview(finish, 'project:other', next, cutoff)).toEqual({ requestId: id, requestChanged: false });
    expect(findEntry(home, id!)).toEqual(current);
    expect(readReviewCursor(home)).toBe(before);
    expect(inDigest()).toBe(true);
    const frozenPointer = readFileSync(pointer, 'utf8');
    expect(JSON.parse(frozenPointer)).toEqual({ requestId: id, cutoff, lastAppliedReply });
    expect(readLogSince(home, cutoff).lines).toMatchObject([{ event: 'updated' }]);
    const afterReply = logSize(home);
    expect(finishOwnerReview(finish, 'any', none, before))
      .toEqual({ requestId: id, requestChanged: false, superseded: true });
    expect(findEntry(home, id!)).toEqual(current);
    expect(readFileSync(pointer, 'utf8')).toBe(frozenPointer);
    expect(readReviewCursor(home)).toBe(before);
    expect(logSize(home)).toBe(afterReply);

    const pending = readPendingOwnerReplies(home, finish.now)!;
    expect(pending.replies).toMatchObject([{ timestamp, ordinal: 2, text: 'Late reply' }]);
    const apply = { ...finish, identity: { ...finish.identity, session: 'apply-20261018T000000Z-abcdef12-finish' } };
    expect(finishApplyReplies(apply, pending, {
      appliedText: 'none', unclearText: '- 1: Needs clarification', applied: false, allApplied: false,
    }).closed).toBe(false);
    const applied = findEntry(home, id!);
    expect(applied.status).toBe('active');
    expect(readPendingOwnerReplies(home, finish.now)).toBeNull();
    expect(readReviewCursor(home)).toBe(before);
    expect(inDigest()).toBe(true);

    const tail = applied.body.slice(applied.body.indexOf('## Reply ('));
    const retryCutoff = logSize(home);
    expect(finishOwnerReview(finish, 'project:other', next, retryCutoff)).toEqual({ requestId: id, requestChanged: true });
    expect(findEntry(home, id!)).toMatchObject({
      to: 'any', title: 'Owner decisions (2)', body: `- New question?\n- Another?\n\n${tail}`,
    });
    expect(readRevision(home, id!, 0)?.before.body).toBe(applied.body);
    expect(readLogSince(home, retryCutoff).lines).toMatchObject([{ event: 'revised' }]);
    expect(readReviewCursor(home)).toBe(retryCutoff);
    expect(inDigest()).toBe(false);
    expect(finishOwnerReview(finish, 'any', none, logSize(home))).toEqual({ requestId: id, requestChanged: true });
    expect(findEntry(home, id!)).toMatchObject({ status: 'done', body: expect.stringContaining(tail) });
  });

  it('acknowledges the backlog with explicit none without closing a request with pending replies', () => {
    const { home, owner, finish, pointer } = world();
    const { requestId: id } = finishOwnerReview(finish, 'any', ask('First question?'), 0);
    const rule = createEntry(owner, { kind: 'rule', scope: 'global', title: 'New rule' });
    const cutoff = logSize(home);
    const current = replyToRequest(owner, id!, 'Keep it.');
    const afterReply = logSize(home);
    const inDigest = () => reviewDetails(owner, { peek: true }).new.some(({ id }) => id === rule.id);
    expect(inDigest()).toBe(true);

    expect(finishOwnerReview(finish, 'any', none, cutoff)).toEqual({ requestId: id, requestChanged: false });
    expect(findEntry(home, id!)).toEqual(current);
    expect(logSize(home)).toBe(afterReply);
    expect(JSON.parse(readFileSync(pointer, 'utf8'))).toEqual({ requestId: id, cutoff });
    expect(readReviewCursor(home)).toBe(cutoff);
    expect(inDigest()).toBe(false);
  });

  it('recovers a missing pointer, never adopting an unrelated Bosun request, then closes with the standard note', () => {
    const { home, finish, pointer } = world();
    const unrelated = createEntry({ ...finish, identity: { ...finish.identity, session: 'bosun-20261018T000000Z' } }, {
      kind: 'request', title: 'Owner decisions (1)', to: 'any',
    });
    const { requestId: id } = finishOwnerReview(finish, 'any', ask('Question?'), 0);
    const cutoff = logSize(home);
    rmSync(pointer);
    expect(readOpenDecisionsRequest(home, finish.now)?.id).toBe(id);
    expect(finishOwnerReview(finish, 'any', none, cutoff)).toEqual({ requestId: id, requestChanged: true });
    expect(JSON.parse(readFileSync(pointer, 'utf8'))).toEqual({ requestId: id, cutoff });
    expect(findEntry(home, id!)).toMatchObject({ status: 'done', body: expect.stringMatching(/\nNo decisions left\n$/) });
    expect(findEntry(home, unrelated.id)).toEqual(unrelated);
    expect(readReviewCursor(home)).toBe(cutoff);
    expect(readLogSince(home, cutoff).lines).toMatchObject([{ id, event: 'status', status: 'done' }]);
    const end = logSize(home);
    expect(finishOwnerReview(finish, 'any', none, end)).toEqual({ requestId: null, requestChanged: false });
    expect(JSON.parse(readFileSync(pointer, 'utf8'))).toEqual({ requestId: id, cutoff: end });
  });

  it('does not treat an unreadable pointer as missing or change the active request', () => {
    const { home, finish, pointer } = world();
    const { requestId } = finishOwnerReview(finish, 'any', ask('Keep this question?'), 200);
    const active = findEntry(home, requestId!);
    const end = logSize(home);
    rmSync(pointer);
    mkdirSync(pointer); // Reading this path as a file fails with EISDIR.
    expect(() => readOpenDecisionsRequest(home, finish.now)).toThrow(/EISDIR/);
    expect(() => finishOwnerReview(finish, 'any', none, 100)).toThrow(/EISDIR/);
    expect(findEntry(home, requestId!)).toEqual(active);
    expect(readReviewCursor(home)).toBe(200);
    expect(logSize(home)).toBe(end);
  });

  it('refuses ambiguous recovery without acknowledging anything, but accepts a valid pointer', () => {
    const { home, owner, finish, pointer } = world();
    const { requestId: id } = finishOwnerReview(finish, 'any', ask('One?'), 0);
    createEntry(finish, { kind: 'request', title: 'Duplicate', to: 'any', scope: 'global' });
    expect(readOpenDecisionsRequest(home, finish.now)?.id).toBe(id);
    const unrelated = createEntry(owner, { kind: 'request', title: 'Not managed', to: 'any' });
    const badPointer = JSON.stringify({ requestId: unrelated.id });
    writeFileSync(pointer, badPointer);
    const cutoff = logSize(home);
    expect(() => readOpenDecisionsRequest(home, finish.now)).toThrow(/multiple active owner decisions requests/);
    expect(() => finishOwnerReview(finish, 'any', none, cutoff)).toThrow(/multiple active owner decisions requests/);
    expect(logSize(home)).toBe(cutoff);
    expect(readReviewCursor(home)).toBe(0);
    expect(readFileSync(pointer, 'utf8')).toBe(badPointer);
  });

  it('does not acknowledge the backlog if writing a request fails', () => {
    const { home, owner, finish, pointer } = world();
    createEntry(owner, { kind: 'rule', title: 'Pending review' });
    const cutoff = logSize(home);
    const credential = 'ghp_' + 'abcd1234'.repeat(4);
    expect(() => finishOwnerReview(finish, 'any', ask(credential), cutoff)).toThrow();
    expect(logSize(home)).toBe(cutoff);
    expect(readReviewCursor(home)).toBe(0);
    expect(existsSync(pointer)).toBe(false);
  });
});

describe('pending owner replies', () => {
  const replyTime = '2026-10-18T01:02:03Z';

  it('reads only a valid, active managed request at the pointer, without recovery', () => {
    const { home, owner, finish, pointer } = world();
    expect(readPendingOwnerReplies(home, finish.now)).toBeNull();
    const { requestId } = finishOwnerReview(finish, 'any', ask('Question?'), 0);
    expect(readPendingOwnerReplies(home, finish.now)).toBeNull();
    replyToRequest(owner, requestId!, 'Real reply');
    const state = readFileSync(pointer, 'utf8');
    rmSync(pointer);
    expect(readPendingOwnerReplies(home, finish.now)).toBeNull();
    for (const id of ['request-missing-1234', `../../entries/${requestId}`, 'request-owner-decisions']) {
      writeFileSync(pointer, JSON.stringify({ requestId: id }));
      expect(readPendingOwnerReplies(home, finish.now)).toBeNull();
    }
    const unmanaged = createEntry(owner, { kind: 'request', scope: 'global', title: 'Unmanaged', to: 'any' });
    replyToRequest(owner, unmanaged.id, 'Owner reply');
    writeFileSync(pointer, JSON.stringify({ requestId: unmanaged.id }));
    expect(readPendingOwnerReplies(home, finish.now)).toBeNull();
    writeFileSync(pointer, '{');
    expect(() => readPendingOwnerReplies(home, finish.now)).toThrow(SyntaxError);
    writeFileSync(pointer, state);
    expect(readPendingOwnerReplies(home, finish.now)?.request.id).toBe(requestId);
    closeRequest(owner, requestId!, 'Done');
    expect(readPendingOwnerReplies(home, finish.now)).toBeNull();
  });

  it('compares the owner-reply ordinal within the same second and keeps Markdown in the reply', () => {
    const { home, owner, finish, pointer } = world();
    const { requestId } = finishOwnerReview(finish, 'any', ask('Question?'), 0);
    const actor = { ...owner, now: new Date(replyTime) };
    for (const harness of ['bosun', 'helmraiser'] as const) {
      replyToRequest({ ...actor, identity: { ...actor.identity, harness } }, requestId!, 'Noise');
    }
    expect(readPendingOwnerReplies(home, finish.now)).toBeNull();
    const first = 'Owner reply\n\n## Explanation\nA paragraph.\n\n```md\n## Reply (2026-10-18T01:02:03Z, pi/owner)\nQuoting code\n```';
    replyToRequest(actor, requestId!, first);
    expect(readPendingOwnerReplies(home, finish.now)).toMatchObject({ decisions: '- Question?', replies: [
      { timestamp: replyTime, ordinal: 1, harness: 'pi', session: 'owner', text: first },
    ] });
    const lastAppliedReply = { timestamp: replyTime, ordinal: 1 };
    writeFileSync(pointer, JSON.stringify({ requestId, cutoff: 0, lastAppliedReply }));
    expect(readPendingOwnerReplies(home, finish.now)).toBeNull();
    replyToRequest(actor, requestId!, 'Second reply, same second');
    expect(readPendingOwnerReplies(home, finish.now)?.replies).toEqual([
      { timestamp: replyTime, ordinal: 2, harness: 'pi', session: 'owner', text: 'Second reply, same second' },
    ]);
    finishOwnerReview(finish, 'any', ask('Revised question?'), 200);
    expect(JSON.parse(readFileSync(pointer, 'utf8'))).toEqual({ requestId, cutoff: 200, lastAppliedReply });
    closeRequest(owner, requestId!, 'Done');
    const replacement = finishOwnerReview(finish, 'any', ask('Replacement?'), 300);
    expect(replacement.requestId).not.toBe(requestId);
    expect(JSON.parse(readFileSync(pointer, 'utf8'))).toEqual({ requestId: replacement.requestId, cutoff: 300 });
  });
});

describe('lb reply trigger marker', () => {
  function replyWorld() {
    const { home, owner, finish } = world();
    const { requestId } = finishOwnerReview(finish, 'any', ask('Question?'), 0);
    const marker = join(home, 'state', 'bosun', 'reply-waiting.json');
    const reply = (id: string, harness = 'pi', body = 'Keep it.') => lb(home,
      ['reply', id, '--harness', harness, '--session', 'owner', '--body', body, '--json'], { cwd: owner.cwd });
    return { home, owner, requestId: requestId!, marker, reply };
  }

  it('writes the logged reply timestamp and atomically replaces the marker on another reply', async () => {
    const { home, requestId, marker, reply } = replyWorld();
    expect(existsSync(marker)).toBe(false);
    const check = async (id: string) => {
      const offset = logSize(home);
      expect(await reply(id)).toMatchObject({ code: 0, err: '' });
      const { lines } = readLogSince(home, offset);
      expect(lines).toMatchObject([{ event: 'updated', id: requestId, harness: 'pi', session: 'owner' }]);
      expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ requestId, ts: lines[0]!.ts });
    };
    await check(requestId);
    const inode = statSync(marker).ino;
    await check(requestId.slice(0, -2));
    expect(statSync(marker).ino).not.toBe(inode);
  });

  it('does not mark an owner reply to an unrelated request', async () => {
    const { owner, marker, reply } = replyWorld();
    const other = createEntry(owner, { kind: 'request', scope: 'global', title: 'Unrelated', to: 'any' });
    expect(await reply(other.id)).toMatchObject({ code: 0, err: '' });
    expect(existsSync(marker)).toBe(false);
  });

  it.each([['bosun', 0], ['helmraiser', 0], ['external', 6]] as const)(
    'does not mark a reply from %s', async (harness, code) => {
      const { requestId, marker, reply } = replyWorld();
      expect((await reply(requestId, harness)).code).toBe(code);
      expect(existsSync(marker)).toBe(false);
    },
  );

  it('does not mark a failed reply to a closed decisions request', async () => {
    const { owner, requestId, marker, reply } = replyWorld();
    closeRequest(owner, requestId);
    expect((await reply(requestId)).code).toBe(5);
    expect(existsSync(marker)).toBe(false);
  });

  it('warns once without undoing the saved reply or changing the summary when the marker write fails', async () => {
    const { home, requestId, marker, reply } = replyWorld();
    mkdirSync(marker); // An atomic rename onto a directory fails after the reply is logged.
    const offset = logSize(home);
    const result = await reply(requestId, 'pi', 'Saved reply.');
    expect(result.code).toBe(0);
    const entry = findEntry(home, requestId);
    expect(result.out).toBe(JSON.stringify(summarize(entry)) + '\n');
    expect(result.err).toMatch(/^lb: warning: [^\n]*reply-waiting\.json[^\n]*\n$/);
    expect(entry.body).toContain('Saved reply.');
    expect(readLogSince(home, offset).lines).toMatchObject([
      { event: 'updated', id: requestId, ts: entry.updated, harness: 'pi', session: 'owner' },
    ]);
  });
});

const reviewArgs = ['bosun', '--review', '--runner', 'codex', '--model', ' m ', '--decisions-to', 'project:leeboard'];
const noDecisions = '## Decisions\nnone\n';

function fakeCodex() {
  const w = world();
  const work = tempDir();
  const reportFile = join(work, 'report.md');
  const runnerLog = join(work, 'runner.jsonl');
  const script = join(work, 'steps.json');
  const env = {
    ...process.env, LEEBOARD_HOME: basename(w.home), PATH: `${fakeRunnerBin()}:${process.env.PATH}`,
    FAKE_REPORT_FILE: reportFile, FAKE_RUNNER_LOG: runnerLog, FAKE_LB_SCRIPT: script,
  };
  writeFileSync(script, '[]');
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: dirname(w.home), env: { ...env, ...extra }, encoding: 'utf8', timeout: 5_000,
  });
  const review = (report: string, extra?: NodeJS.ProcessEnv) => {
    writeFileSync(reportFile, report);
    const result = run([...reviewArgs, '--json'], extra);
    expect(result.stdout, result.stderr).not.toBe('');
    return { ...result, record: JSON.parse(result.stdout) };
  };
  return { ...w, run, review, runnerLog, script, reportFile };
}

describe('lb bosun --review', () => {
  beforeAll(requireBuild);

  it('delivers one request, revises it with a cap and preserves the whole report, then closes it', () => {
    const w = fakeCodex();
    const { home } = w;
    const rule = createEntry(w.owner, { kind: 'rule', title: 'Review the settings' });
    // The spawned CLI uses the wall clock even when the test process has a fake clock.
    const dateAgo = (days: number) => new Date(vi.getRealSystemTime() - days * 86_400_000).toISOString();
    const hold = sampleEntry({ id: 'hold-check-0001', kind: 'hold', title: 'Wait for the check', updated: dateAgo(10), release: 'Check passes' });
    const lapsed = sampleEntry({ id: 'hold-lapsed-0002', kind: 'hold', until: dateAgo(2).slice(0, 10) });
    for (const entry of [hold, lapsed]) writeEntry(home, entry);
    const fullId = 'bosun-20261018T000000Z';
    const dir = join(home, 'state', 'bosun');
    mkdirSync(join(dir, fullId), { recursive: true });
    const pointer = JSON.stringify({ runId: fullId, logOffset: 0 });
    writeFileSync(join(dir, 'last-clean.json'), pointer);
    writeFileSync(join(dir, fullId, 'report.md'), '## Contradictions for the owner\nReview conflict\n## Left alone with doubt\nReview doubt\n');
    const cutoff = logSize(home);
    const release = ['release', hold.id, '--note', 'check.txt records a pass'];
    writeFileSync(w.script, JSON.stringify([{ args: release }]));
    const report = '\n## Closed\n- Claimed another closure\n\n## Decisions\n- Keep the rule?\n\n## Appendix\nPreserve trailing spaces  \n';
    const first = w.review(report);
    expect(first.status, first.stderr).toBe(0);
    const a = first.record;
    expect(a).toMatchObject({
      runId: expect.stringMatching(/^review-\d{8}T\d{6}Z-[a-f0-9]{8}$/), clean: true,
      runner: 'codex', model: { requested: 'm', reported: null }, closed: 1, decisions: 1, omittedDecisions: 0,
      requestChanged: true, requestId: expect.any(String), usage: expect.any(Object),
    });
    expect(a).not.toHaveProperty('mirror');
    expect(a.dir).toBe(join(dir, a.runId));
    expect(readdirSync(a.dir).sort()).toEqual(['prompt.md', 'report.md', 'run.json', 'stderr.log', 'transcript.jsonl']);
    expect(JSON.parse(readFileSync(join(a.dir, 'run.json'), 'utf8'))).toEqual(a);
    expect(readFileSync(a.reportPath, 'utf8')).toBe(report);
    expect(readFileSync(join(a.dir, 'stderr.log'), 'utf8')).toContain(`$ lb ${release.join(' ')} -> 0`);
    expect(readFileSync(join(a.dir, 'transcript.jsonl'), 'utf8')).toContain('turn.completed');
    const prompt = readFileSync(join(a.dir, 'prompt.md'), 'utf8');
    for (const text of [rule.id, 'Review conflict', 'Review doubt', hold.id, 'Check passes', '10 days']) expect(prompt).toContain(text);
    const call = JSON.parse(readFileSync(w.runnerLog, 'utf8'));
    expect(call).toMatchObject({ cwd: home, env: { LEEBOARD_HOME: home, LEEBOARD_HARNESS: 'bosun', LEEBOARD_SESSION: a.runId } });
    expect(call.args.at(-1)).toBe(prompt + '\nRun the Bosun owner review now.');
    expect(findEntry(home, lapsed.id).status).toBe('active');
    expect(findEntry(home, a.requestId)).toMatchObject({
      status: 'active', to: 'project:leeboard', author: { harness: 'bosun', session: `${a.runId}-finish` },
    });
    expect(readReviewCursor(home)).toBe(cutoff);
    const digest = w.run(['review']).stdout;
    expect(digest).toContain('## Closed');
    expect(digest).toContain(hold.id);
    expect(digest).not.toContain(a.requestId);
    expect(digest).not.toContain(rule.id);

    writeFileSync(w.script, '[]');
    const questions = Array.from({ length: 7 }, (_, i) => `- Question ${i + 1}?\n`);
    const many = '## Decisions\n' + questions.join('');
    const second = w.review(many);
    expect(second.status, second.stderr).toBe(0);
    expect(second.record).toMatchObject({ closed: 0, decisions: 5, omittedDecisions: 2, requestId: a.requestId, requestChanged: true });
    expect(second.record.runId).not.toBe(a.runId);
    expect(readFileSync(second.record.reportPath, 'utf8')).toBe(many);
    expect(readFileSync(join(second.record.dir, 'prompt.md'), 'utf8')).toContain('- Keep the rule?');
    expect(findEntry(home, a.requestId)).toMatchObject({
      title: 'Owner decisions (5)', body: questions.slice(0, 5).join('') + '\n2 more questions are in the run report.\n',
    });
    const requests: Entry[] = JSON.parse(w.run(['list', '--kind', 'request', '--status', 'active', '--json']).stdout);
    expect(requests.map(({ id }) => id)).toEqual([a.requestId]);
    const third = w.review(noDecisions);
    expect(third.status, third.stderr).toBe(0);
    expect(third.record).toMatchObject({ closed: 0, decisions: 0, requestId: a.requestId, requestChanged: true });
    expect(findEntry(home, a.requestId)).toMatchObject({ status: 'done', body: expect.stringMatching(/\nNo decisions left\n$/) });
    expect(readFileSync(join(dir, 'last-clean.json'), 'utf8')).toBe(pointer);
    expect(existsSync(join(dir, 'mirror.json'))).toBe(false);
    expect(w.run(reviewArgs).stdout).toBe('closed 0, decisions 0, request none\n');
  }, 30_000);

  it.each([
    ['runner exit', { FAKE_RUNNER_EXIT: '2' }, noDecisions],
    ['stream error with exit 0', { FAKE_CODEX_STREAM_ERROR: 'turn.failed' }, noDecisions],
    ['missing final message', {}, ' \n'],
    ['malformed decisions', {}, '## Decisions\nnone\n- A mixed response?\n'],
  ] as const)('does not finish after %s', (_description, env, report) => {
    const w = fakeCodex();
    const first = w.review('## Decisions\n- Pending question?\n');
    expect(first.status, first.stderr).toBe(0);
    const id = first.record.requestId;
    createEntry(w.owner, { kind: 'rule', title: 'Still needs review' });
    const paths = [join(scopeDir(w.home, 'global'), `${id}.md`), w.pointer, join(w.home, 'state', 'review.json')];
    const snapshot = () => paths.map((path) => readFileSync(path));
    const before = snapshot();
    const result = w.review(report, env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(result.record.dir);
    expect(result.record).toMatchObject({ clean: false, decisions: 0, requestChanged: false });
    expect(JSON.parse(readFileSync(join(result.record.dir, 'run.json'), 'utf8'))).toEqual(result.record);
    expect(snapshot()).toEqual(before);
    expect(w.run(['review']).stdout).toContain('Still needs review');
  }, 30_000);

  it('reports a stale finish as clean and tells the caller why it did not deliver', () => {
    const w = fakeCodex();
    const { requestId } = finishOwnerReview(w.finish, 'any', ask('A newer question?'), 10_000);
    const latest = findEntry(w.home, requestId!);
    const review = w.review(noDecisions);
    expect(review.status, review.stderr).toBe(0);
    expect(review.record).toMatchObject({ clean: true, decisions: 0, requestId, requestChanged: false, superseded: true });
    expect(w.run(reviewArgs).stdout).toContain('A newer review already delivered');
    expect(findEntry(w.home, requestId!)).toEqual(latest);
    expect(readReviewCursor(w.home)).toBe(10_000);
  }, 30_000);

  it('reports a cursor write failure as unclean', () => {
    const w = fakeCodex();
    createEntry(w.owner, { kind: 'rule', title: 'Pending review' });
    const cutoff = logSize(w.home);
    const cursor = join(w.home, 'state', 'review.json');
    mkdirSync(cursor, { recursive: true }); // An atomic rename onto a directory fails.
    const review = w.review('## Decisions\n- Keep the rule?\n');
    expect(review.status).toBe(1);
    expect(review.stderr).toContain('could not finish owner review');
    expect(review.stderr).toContain(cursor);
    expect(review.record).toMatchObject({ clean: false, decisions: 0, requestChanged: false });
    const request = readOpenDecisionsRequest(w.home, w.finish.now);
    expect(request).toMatchObject({ status: 'active', body: '- Keep the rule?\n' });
    expect(JSON.parse(readFileSync(w.pointer, 'utf8'))).toEqual({ requestId: request!.id, cutoff });
    expect(readReviewCursor(w.home)).toBe(0);
  });

  it('refuses invalid options and targets before writing artifacts or invoking a runner', () => {
    const w = fakeCodex();
    for (const option of [['--full'], ['--quick'], ['--dry-run'], ['--if-changed'], ['--memory-root', 'root']]) {
      expect(w.run([...reviewArgs, ...option]).stderr).toContain('--review does not combine');
    }
    expect(w.run(['bosun', '--decisions-to', 'any']).stderr).toContain('--decisions-to requires');
    expect(w.run(['review', '--decisions-to', 'any']).stderr).toContain('does not apply');
    expect(w.run(reviewArgs.slice(0, -2)).stderr).toContain('--decisions-to');
    expect(w.run([...reviewArgs.slice(0, -1), 'project:../invalid']).stderr).toContain('--decisions-to');
    expect(w.run([...reviewArgs.slice(0, -1), 'session:ghp_' + 'abcd1234'.repeat(4)]).status).toBe(2);
    expect(w.run([...reviewArgs, '--timeout', 'Infinity']).stderr).toContain('--timeout');
    expect(w.run([...reviewArgs, '--model', ' ']).stderr).toContain('--review needs --model');
    expect(w.run([...reviewArgs, '--runner', 'unknown']).stderr).toContain('--review needs --runner');
    expect(w.run([...reviewArgs, '--thinking', 'max']).stderr).toContain('not a codex level');
    expect(existsSync(w.runnerLog)).toBe(false);
    expect(existsSync(join(w.home, 'state', 'bosun'))).toBe(false);
  }, 30_000);

  it('loads the review command only in the review branch of the built dispatch', () => {
    const dispatch = readFileSync(join(dirname(CLI), 'commands', 'bosun.js'), 'utf8');
    expect(dispatch).toContain("await import('./bosun-review.js')");
    expect(dispatch).not.toMatch(/^import\s+.*bosun-review\.js/m);
  });
});

const applyArgs = ['bosun', '--apply-replies', '--runner', 'codex', '--model', ' m '];
const completeReport = '## Applied\n- 1: Followed the owner reply\n\n## Unclear\nnone\n';
const idle = '{"skipped":true,"reason":"no new reply"}\n';

function apply(w: ReturnType<typeof fakeCodex>, report: string, extra?: NodeJS.ProcessEnv, flags: string[] = []) {
  writeFileSync(w.reportFile, report);
  const result = w.run([...applyArgs, '--json', ...flags], extra);
  expect(result.stdout, result.stderr).not.toBe('');
  return { ...result, record: JSON.parse(result.stdout) };
}

function decisionsWithReply(w: ReturnType<typeof world>, ...questions: string[]) {
  const { requestId } = finishOwnerReview(w.finish, 'any', ask(...questions), 120);
  const owner = { ...w.owner, now: new Date('2026-10-18T01:00:00Z') };
  replyToRequest(owner, requestId!, 'Follow the first instruction.');
  return { requestId: requestId!, owner };
}

describe('lb bosun --apply-replies', () => {
  beforeAll(requireBuild);

  it('checks for idle work without starting any process, scanning, reading the log or writing', async () => {
    const { home, owner, finish } = world();
    const launches = [childProcess.execFileSync, childProcess.spawnSync, childProcess.spawn];
    const scans = [vi.spyOn(store, 'listEntries'), vi.spyOn(store, 'listEntriesWithDiagnostics'),
      vi.spyOn(store, 'findEntry'), vi.spyOn(log, 'readLogSince'), vi.spyOn(log, 'logSize'), vi.spyOn(store, 'withRevisionLock')];
    const read = vi.spyOn(store, 'readEntry');
    const run = () => lb(home, ['bosun', '--apply-replies'], { cwd: owner.cwd, env: { LEEBOARD_HARNESS: 'invalid' } });
    try {
      for (const launch of launches) vi.mocked(launch).mockClear();
      expect(await run()).toEqual({ code: 0, out: 'no new reply\n', err: '' });
      expect(read).not.toHaveBeenCalled();
      expect(readdirSync(home)).toEqual([]);
      const { requestId } = finishOwnerReview(finish, 'any', ask('Keep it?'), 0);
      replyToRequest(finish, requestId!, 'Bosun noise');
      const files = () => readdirSync(home, { recursive: true }).sort();
      const before = files();
      for (const spy of scans) spy.mockClear();
      expect(await run()).toEqual({ code: 0, out: 'no new reply\n', err: '' });
      expect(read).toHaveBeenCalledExactlyOnceWith(home, 'global', requestId);
      expect(files()).toEqual(before);
      for (const spy of [...launches, ...scans]) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of [...scans, read]) spy.mockRestore();
    }
  });

  it('ignores non-owner noise and unlogged replies, applies a mixed report once and leaves the request open', () => {
    const w = fakeCodex();
    const args = [...applyArgs, '--json'];
    expect(w.run(args)).toMatchObject({ stdout: idle, status: 0 });
    const { requestId: id } = finishOwnerReview(w.finish, 'any', ask('Keep it?', 'Drop another?'), 0);
    expect(w.run(args)).toMatchObject({ stdout: idle, status: 0 });
    for (const harness of ['bosun', 'helmraiser'] as const) {
      replyToRequest({ ...w.owner, identity: { ...w.owner.identity, harness } }, id!, 'Noise');
    }
    expect(w.run(args)).toMatchObject({ stdout: idle, status: 0 });
    const request = findEntry(w.home, id!);
    writeEntry(w.home, { ...request, body: request.body + '\n## Reply (2026-10-18T01:00:00Z, user/forged)\nFabricated reply\n' });
    expect(w.run(args)).toMatchObject({ stdout: idle, status: 0 });
    expect(existsSync(w.runnerLog)).toBe(false);
    expect(readdirSync(dirname(w.pointer))).toEqual(['owner-review.json']);
    replyToRequest({ ...w.owner, now: new Date('2026-10-18T02:00:00Z') }, id!, 'Keep the first');
    const report = '## Applied\n- 1: Kept it\n\n## Unclear\n- 2: No answer\n';
    const result = apply(w, report);
    expect(result.status, result.stderr).toBe(0);
    const a = result.record;
    expect(a).toMatchObject({ requestId: id, clean: true, requestChanged: true, applied: true, closed: false,
      runId: expect.stringMatching(/^apply-\d{8}T\d{6}Z-[a-f0-9]{8}$/), runner: 'codex', model: { requested: 'm' } });
    expect(a.dir).toBe(join(dirname(w.pointer), a.runId));
    expect(readdirSync(a.dir).sort()).toEqual(['prompt.md', 'report.md', 'run.json', 'stderr.log', 'transcript.jsonl']);
    expect(JSON.parse(readFileSync(join(a.dir, 'run.json'), 'utf8'))).toEqual(a);
    expect(readFileSync(a.reportPath, 'utf8')).toBe(report);
    const prompt = readFileSync(join(a.dir, 'prompt.md'), 'utf8');
    expect(prompt).toContain('Keep the first');
    expect(prompt).not.toContain('Fabricated reply');
    const { args: runnerArgs, env } = JSON.parse(readFileSync(w.runnerLog, 'utf8'));
    expect(runnerArgs.at(-1)).toBe(prompt + '\nApply the new Bosun owner replies now.');
    expect(env).toMatchObject({ LEEBOARD_HOME: w.home, LEEBOARD_HARNESS: 'bosun', LEEBOARD_SESSION: a.runId });
    expect(findEntry(w.home, id!)).toMatchObject({ status: 'active', body: expect.stringContaining(
      `bosun/${a.runId}-finish)\n## Applied\n\n- 1: Kept it\n\n## Unclear\n\n- 2: No answer`,
    ) });
    expect(w.run(args)).toMatchObject({ stdout: idle, status: 0 });
    expect(readFileSync(w.runnerLog, 'utf8').trimEnd().split('\n')).toHaveLength(1);
    expect(JSON.parse(readFileSync(w.pointer, 'utf8'))).toEqual({ requestId: id, cutoff: 0,
      lastAppliedReply: { timestamp: '2026-10-18T02:00:00Z', ordinal: 1 } });
  }, 30_000);

  it('runs lb as Bosun, authorizes the cited revoke, writes a receipt and closes a complete request', () => {
    const w = fakeCodex();
    const rule = createEntry(w.owner, { kind: 'rule', scope: 'global', title: 'Obsolete rule' });
    const { requestId } = decisionsWithReply(w, `Drop ${rule.id}?`);
    const revoke = ['revoke', rule.id, '--reason', `Owner confirmed on ${requestId}`];
    writeFileSync(w.script, JSON.stringify([{ args: revoke }]));
    const { status, stderr, record } = apply(w, completeReport);
    expect(status, stderr).toBe(0);
    expect(record).toMatchObject({ requestId, clean: true, requestChanged: true, applied: true, closed: true });
    expect(readFileSync(join(record.dir, 'stderr.log'), 'utf8')).toContain(`$ lb ${revoke.join(' ')} -> 0`);
    expect(findEntry(w.home, rule.id)).toMatchObject({ status: 'revoked', body: expect.stringContaining(`bosun/${record.runId}`) });
    expect(findEntry(w.home, requestId)).toMatchObject({ status: 'done', body: expect.stringContaining(`All decisions applied for ${requestId}`) });
    expect(readReviewCursor(w.home)).toBe(120);
  }, 30_000);

  it('consumes Applied. with a receipt but no confirmed application or closure', () => {
    const w = fakeCodex();
    const { requestId } = decisionsWithReply(w, 'Keep the rule?');
    expect(apply(w, 'Applied.')).toMatchObject({ status: 0, record: { requestId, clean: true, requestChanged: true, applied: false, closed: false } });
    expect(findEntry(w.home, requestId)).toMatchObject({ status: 'active', body: expect.stringContaining('> Applied.') });
    expect(w.run(applyArgs).stdout).toBe('no new reply\n');
    expect(readFileSync(w.runnerLog, 'utf8').trimEnd().split('\n')).toHaveLength(1);
  }, 30_000);

  it.each([
    ['runner exit', { FAKE_RUNNER_EXIT: '2' }, completeReport, []],
    ['stream error', { FAKE_CODEX_STREAM_ERROR: 'turn.failed' }, completeReport, []],
    ['timeout', { FAKE_RUNNER_SLEEP_MS: '2000' }, completeReport, ['--timeout', '0.005']],
    ['missing report', {}, '  \n', []],
    ['invalid report', {}, 'I did it.', []],
    ['failed finish (receipt rejected)', {}, completeReport.replace('Followed the owner reply', 'ghp_' + 'abcd1234'.repeat(4)), []],
  ] as const)('leaves the batch to retry after %s', (_failure, env, report, flags) => {
    const w = fakeCodex();
    const { requestId } = decisionsWithReply(w, 'Keep the rule?');
    const paths = [join(scopeDir(w.home, 'global'), `${requestId}.md`), join(w.home, 'log.jsonl')];
    const snapshot = () => paths.map((path) => readFileSync(path));
    const before = snapshot();
    const first = apply(w, report, env, [...flags]);
    expect(first).toMatchObject({ status: 1, record: { clean: false, requestId, requestChanged: false, applied: false, closed: false } });
    expect(first.stderr).toContain(first.record.dir);
    expect(JSON.parse(readFileSync(join(first.record.dir, 'run.json'), 'utf8'))).toEqual(first.record);
    expect(snapshot()).toEqual(before);
    expect(JSON.parse(readFileSync(w.pointer, 'utf8'))).toEqual({ requestId, cutoff: 120, failedAttempts: 1,
      failedReply: { timestamp: '2026-10-18T01:00:00Z', ordinal: 1 } });
    const retry = apply(w, completeReport);
    expect(retry).toMatchObject({ status: 0, record: { clean: true, requestId, requestChanged: true, applied: true, closed: true } });
    expect(retry.record.runId).not.toBe(first.record.runId);
  }, 30_000);

  it('consumes a report with neither outcome as a request to rephrase', () => {
    const w = fakeCodex();
    const { requestId } = decisionsWithReply(w, 'Keep the rule?');
    expect(apply(w, '## Applied\nnone\n## Unclear\nnone')).toMatchObject({ status: 0,
      record: { clean: true, requestChanged: true, applied: false, closed: false } });
    expect(findEntry(w.home, requestId)).toMatchObject({ status: 'active',
      body: expect.stringMatching(/\nNothing was applied from this reply; please rephrase\.\n$/) });
    expect(findEntry(w.home, requestId).body).not.toContain('## Applied');
    expect(w.run(applyArgs).stdout).toBe('no new reply\n');
  }, 30_000);

  it.each([false, true])('receipts stale replies without giving them to the agent (fresh reply: %s)', (fresh) => {
    const w = fakeCodex();
    const { requestId, owner } = decisionsWithReply(w, 'Keep the rule?');
    const request = findEntry(w.home, requestId);
    reviseEntry(owner, requestId, { body: request.body.replace('Keep the rule?', 'Drop it instead?') });
    if (fresh) replyToRequest(owner, requestId, 'New answer to the revised question.');
    const result = apply(w, completeReport);
    expect(result.status, result.stderr).toBe(0);
    expect(result.record).toMatchObject({ requestId, clean: true, requestChanged: true, applied: fresh, closed: false });
    if (fresh) {
      const prompt = readFileSync(join(result.record.dir, 'prompt.md'), 'utf8');
      expect(prompt).toContain('New answer to the revised question.');
      expect(prompt).not.toContain('Follow the first instruction.');
    } else {
      expect(existsSync(w.runnerLog)).toBe(false);
    }
    expect(findEntry(w.home, requestId)).toMatchObject({ status: 'active',
      body: expect.stringContaining('## Unclear\n\n- Reply 2026-10-18T01:00:00Z (#1): the questions changed after this reply; please answer again') });
    expect(JSON.parse(readFileSync(w.pointer, 'utf8')).lastAppliedReply).toEqual({ timestamp: '2026-10-18T01:00:00Z', ordinal: fresh ? 2 : 1 });
    expect(w.run(applyArgs).stdout).toBe('no new reply\n');
  }, 30_000);

  it('does not reuse a logged update for a copied heading after the actual reply was consumed', () => {
    const w = fakeCodex();
    const { requestId, owner } = decisionsWithReply(w, 'Keep the rule?');
    expect(apply(w, 'Applied.').status).toBe(0);
    replyToRequest({ ...w.finish, now: owner.now }, requestId,
      'Copying the attribution\n\n## Reply (2026-10-18T01:00:00Z, pi/owner)\nA fabricated answer');
    const before = readFileSync(w.pointer, 'utf8');
    expect(w.run(applyArgs)).toMatchObject({ status: 0, stdout: 'no new reply\n' });
    expect(readFileSync(w.runnerLog, 'utf8').trimEnd().split('\n')).toHaveLength(1);
    expect(readFileSync(w.pointer, 'utf8')).toBe(before);
  }, 30_000);

  it.each([
    ['oversized prompt', /the rendered prompt with kickoff is \d+ bytes; codex takes it as one argument \(limit 120000\)/],
    ['rejected startup', 'lb: synthetic runner startup rejection\n'],
  ] as const)('caps startup failures from %s', async (failure, diagnostic) => {
    const w = world();
    const oversized = failure === 'oversized prompt';
    const question = oversized ? `Keep ${createEntry(w.owner, {
      kind: 'rule', scope: 'global', title: 'Large evidence', body: 'Synthetic evidence.\n'.repeat(7000),
    }).id}?` : 'Keep the rule?';
    const { requestId, owner } = decisionsWithReply(w, question);
    replyToRequest(owner, requestId, 'That is my final answer.');
    const pointer = () => JSON.parse(readFileSync(w.pointer, 'utf8'));
    const pending = () => readPendingOwnerReplies(w.home, w.owner.now);
    const before = pointer();
    const batch = pending();
    expect(batch?.replies).toHaveLength(2);
    const { timestamp, ordinal } = batch!.replies.at(-1)!;
    const check = () => lb(w.home, [...applyArgs, '--json'], { cwd: w.owner.cwd, env: { PATH: '' } });
    const spawn = vi.mocked(childProcess.spawn).mockClear().mockImplementation(() => {
      throw new Error('synthetic runner startup rejection');
    });
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const result = await check();
        expect(result).toMatchObject({ code: 1, out: '' });
        if (typeof diagnostic === 'string') expect(result.err).toBe(diagnostic);
        else expect(result.err).toMatch(diagnostic);
        expect(spawn).toHaveBeenCalledTimes(oversized ? 0 : attempt);
        expect(pointer()).toEqual({ ...before, failedAttempts: attempt, failedReply: { timestamp, ordinal } });
        expect(pending()).toEqual(batch);
      }
      for (const notify of [true, false]) {
        const result = await check();
        expect(result).toMatchObject({ code: 0, err: '' });
        expect(JSON.parse(result.out)).toEqual({
          skipped: true, reason: 'giving up after 3 failed attempts on this reply', requestId, notify,
        });
        expect(spawn).toHaveBeenCalledTimes(oversized ? 0 : 3);
        expect(pointer().failedAttempts).toBe(3);
        expect(pending()).toEqual(batch);
      }
    } finally {
      spawn.mockReset();
    }
  });

  it('skips the fourth attempt, signals only once, and resets for a newer reply in the same second', () => {
    const w = fakeCodex();
    const { requestId, owner } = decisionsWithReply(w, 'Keep the rule?');
    const launches = () => readFileSync(w.runnerLog, 'utf8').trimEnd().split('\n').length;
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(apply(w, completeReport, { FAKE_RUNNER_EXIT: '2' }).status).toBe(1);
      expect(JSON.parse(readFileSync(w.pointer, 'utf8'))).toMatchObject({ requestId, cutoff: 120, failedAttempts: attempt,
        failedReply: { timestamp: '2026-10-18T01:00:00Z', ordinal: 1 } });
    }
    expect(launches()).toBe(3);
    const reason = 'giving up after 3 failed attempts on this reply';
    for (const notify of [true, false]) {
      expect(apply(w, completeReport)).toMatchObject({ status: 0, record: { requestId, skipped: true, reason, notify } });
      expect(launches()).toBe(3);
    }
    expect(w.run(applyArgs).stdout).toBe(`${reason}\n`);
    replyToRequest(owner, requestId, 'Here is a newer answer.');
    expect(apply(w, completeReport, { FAKE_RUNNER_EXIT: '2' }).status).toBe(1);
    expect(launches()).toBe(4);
    expect(JSON.parse(readFileSync(w.pointer, 'utf8'))).toEqual({ requestId, cutoff: 120, failedAttempts: 1,
      failedReply: { timestamp: '2026-10-18T01:00:00Z', ordinal: 2 } });
    expect(apply(w, completeReport)).toMatchObject({ status: 0, record: { clean: true, applied: true, closed: true } });
    expect(JSON.parse(readFileSync(w.pointer, 'utf8'))).toEqual({ requestId, cutoff: 120,
      lastAppliedReply: { timestamp: '2026-10-18T01:00:00Z', ordinal: 2 } });
  }, 30_000);

  it('rejects incompatible options and validates runner options only when there is work', () => {
    const w = fakeCodex();
    expect(w.run(['bosun', '--apply-replies']).stdout).toBe('no new reply\n');
    for (const option of [['--review'], ['--full'], ['--quick'], ['--dry-run'], ['--if-changed'], ['--memory-root', 'root'], ['--decisions-to', 'any']]) {
      expect(w.run([...applyArgs, ...option]).stderr).toContain('--apply-replies does not combine');
    }
    expect(w.run(['review', '--apply-replies']).stderr).toContain('does not apply');
    decisionsWithReply(w, 'Keep the rule?');
    const before = readFileSync(w.pointer);
    for (const [option, message] of [[['--runner', 'bad'], '--apply-replies needs --runner'],
      [['--model', ' '], '--apply-replies needs --model'], [['--thinking', 'max'], 'not a codex level'],
      [['--timeout', 'Infinity'], '--timeout must be a positive number']] as const) {
      const result = w.run([...applyArgs, ...option]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(readFileSync(w.pointer)).toEqual(before);
    }
    expect(existsSync(w.runnerLog)).toBe(false);
    expect(readdirSync(dirname(w.pointer))).toEqual(['owner-review.json']);
  }, 30_000);
});

describe('apply finish rechecks the snapshot', () => {
  const report = parseApplyReport(completeReport, 1)!;

  it('leaves a same-second owner reply that arrives mid-run for the next tick and skips duplicate delivery', () => {
    const w = world();
    const { requestId, owner } = decisionsWithReply(w, 'Keep the rule?');
    const captured = readPendingOwnerReplies(w.home, w.finish.now)!;
    replyToRequest(owner, requestId, 'Wait, drop it instead.');
    expect(finishApplyReplies(w.finish, captured, report)).toEqual({ requestId, requestChanged: true, applied: true, closed: false });
    expect(findEntry(w.home, requestId).status).toBe('active');
    expect(readPendingOwnerReplies(w.home, w.finish.now)?.replies).toMatchObject([{ ordinal: 2, text: 'Wait, drop it instead.' }]);
    const end = logSize(w.home);
    expect(finishApplyReplies(w.finish, captured, report)).toEqual({ requestId, requestChanged: false, applied: false, closed: false });
    expect(logSize(w.home)).toBe(end);
    expect(readReviewCursor(w.home)).toBe(120);
  });

  it('does not close a request whose decisions changed, and preserves the current cutoff', () => {
    const w = world();
    const { requestId } = decisionsWithReply(w, 'Keep the rule?');
    const captured = readPendingOwnerReplies(w.home, w.finish.now)!;
    reviseEntry(w.owner, requestId, { body: captured.request.body.replace('Keep the rule?', 'Revised question?') });
    finishOwnerReview(w.finish, 'any', ask('Revised question?'), 240);
    expect(readReviewCursor(w.home)).toBe(120);
    expect(finishApplyReplies(w.finish, captured, report)).toEqual({ requestId, requestChanged: true, applied: true, closed: false });
    expect(findEntry(w.home, requestId)).toMatchObject({ status: 'active', body: expect.stringContaining('- Revised question?') });
    expect(JSON.parse(readFileSync(w.pointer, 'utf8'))).toMatchObject({ cutoff: 240, lastAppliedReply: { ordinal: 1 } });
    expect(readReviewCursor(w.home)).toBe(120);
  });
});

const deploy = join(import.meta.dirname, '..', 'deploy');
const replyScript = join(deploy, 'bosun-replies.sh');
const replyLock = 'leeboard-bosun-replies.lock';

function dailyFixture(overrides: NodeJS.ProcessEnv = {}) {
  const store = tempDir();
  const bin = tempDir();
  const callsFile = join(bin, 'calls.jsonl');
  for (const program of ['node', 'git', 'notify-send', 'systemctl']) {
    writeFileSync(join(bin, program), `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const program = ${JSON.stringify(program)};
const env = process.env;
if (program === 'node' && args[0] === '-e') {
  process.exit(spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1);
}
appendFileSync(env.CALLS_FILE, JSON.stringify({ program, args, cwd: process.cwd() }) + '\\n');
if (program === 'git') process.exit(args[0] === 'diff' ? 1 : 0);
if (program === 'notify-send') process.exit(Number(env.NOTIFY_STATUS ?? 0));
// The backstop must not need a service start, even when the start limit is exhausted.
if (program === 'systemctl') process.exit(1);
if (args.includes('--apply-replies')) {
  if (env.HOLD_APPLY) readFileSync(0, 'utf8');
  process.stdout.write(${JSON.stringify(idle)});
  process.exit(Number(env.APPLY_STATUS ?? 0));
}
if (args.includes('--review')) {
  console.log(env.REVIEW_JSON);
  process.exit(Number(env.REVIEW_STATUS ?? 0));
}
process.exit(Number(env.FIRST_STATUS ?? 0));
`, { mode: 0o755 });
  }
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS_FILE: callsFile, LEEBOARD_HOME: store,
    XDG_RUNTIME_DIR: process.platform === 'linux' ? bin : '',
    LEEBOARD_BOSUN_MODEL: 'full-model', LEEBOARD_BOSUN_RUNNER: 'claude', LEEBOARD_BOSUN_THINKING: 'low',
    LEEBOARD_BOSUN_REVIEW_MODEL: 'separate review model', LEEBOARD_BOSUN_REVIEW_RUNNER: 'codex',
    LEEBOARD_BOSUN_REVIEW_THINKING: 'high', LEEBOARD_BOSUN_DECISIONS_TO: 'project:leeboard',
    REVIEW_JSON: JSON.stringify({ requestChanged: true, requestId: 'request-owner-decisions-0001' }),
    ...overrides,
  };
  const calls = (): { program: string; args: string[]; cwd: string }[] => existsSync(callsFile)
    ? readFileSync(callsFile, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line)) : [];
  return { script: join(deploy, 'bosun-daily.sh'), options: { cwd: bin, env }, calls, store };
}

function daily(overrides?: NodeJS.ProcessEnv) {
  const { script, options, calls, store } = dailyFixture(overrides);
  const result = spawnSync('bash', [script], { ...options, encoding: 'utf8', timeout: 5_000 });
  return { result, calls: calls(), store };
}

describe('daily deployment', () => {
  it('runs full maintenance, the reply backstop and review in order, and alerts with just the request id', () => {
    const { result, calls, store } = daily();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ requestChanged: true, requestId: 'request-owner-decisions-0001' });
    expect(result.stderr).toBe(idle);
    expect(calls.map(({ program }) => program)).toEqual(['node', 'node', 'node', 'notify-send', 'git', 'git', 'git', 'git']);
    expect(calls[0]!.args).toEqual([CLI, 'bosun', '--full', '--if-changed', '--runner', 'claude',
      '--model', 'full-model', '--thinking', 'low', '--timeout', '30']);
    expect(calls[1]!.args).toEqual([CLI, 'bosun', '--apply-replies', '--json', '--timeout', '30', '--runner', 'codex',
      '--model', 'separate review model', '--thinking', 'high']);
    expect(calls[2]!.args).toEqual([CLI, 'bosun', '--review', '--json', '--timeout', '30', '--runner', 'codex',
      '--model', 'separate review model', '--decisions-to', 'project:leeboard', '--thinking', 'high']);
    expect(calls[3]!.args).toEqual(['Bosun owner review', 'Request: request-owner-decisions-0001']);
    expect(calls.slice(4).map(({ args }) => args[0])).toEqual(['add', 'diff', 'commit', 'push']);
    expect(calls.slice(4).every(({ cwd }) => cwd === store)).toBe(true);
  });

  it('runs the reply backstop and review after quick maintenance and defaults both runners to pi', () => {
    const { result, calls } = daily({ XDG_RUNTIME_DIR: '', LEEBOARD_BOSUN_MODEL: '',
      LEEBOARD_BOSUN_REVIEW_RUNNER: '', LEEBOARD_BOSUN_REVIEW_THINKING: '' });
    expect(result.status, result.stderr).toBe(0);
    expect(calls[0]!.args).toEqual([CLI, 'bosun']);
    expect(calls[1]!.args).toEqual([CLI, 'bosun', '--apply-replies', '--json', '--timeout', '30', '--runner', 'pi',
      '--model', 'separate review model']);
    expect(calls[2]!.args).toEqual([CLI, 'bosun', '--review', '--json', '--timeout', '30', '--runner', 'pi',
      '--model', 'separate review model', '--decisions-to', 'project:leeboard']);
  });

  it.runIf(process.platform === 'linux')('skips a busy backstop and reviews without waiting for the path-triggered check', async () => {
    const { script, options, calls } = dailyFixture();
    const service = readFileSync(join(deploy, 'leeboard-bosun-replies.service.in'), 'utf8');
    const [command, ...args] = service.match(/^ExecStart=(.+)$/m)![1]!.split(' ')
      .map((arg) => arg.replace('%t', options.env.XDG_RUNTIME_DIR).replace('@REPO@', dirname(deploy)));
    const replies = spawn(command!, args, { ...options, env: { ...options.env, HOLD_APPLY: '1' },
      stdio: ['pipe', 'ignore', 'ignore'], timeout: 15_000 });
    const repliesDone = once(replies, 'close');
    try {
      await vi.waitFor(() => expect(calls()[0]?.args[2]).toBe('--apply-replies'), { timeout: 5_000 });
      const result = spawnSync('bash', [script], { ...options, encoding: 'utf8', timeout: 5_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('Bosun reply check already running; skipping daily backstop.\n');
      expect(replies.exitCode).toBeNull();
      expect(calls().filter(({ program }) => program === 'node').map(({ args }) => args[2]))
        .toEqual(['--apply-replies', '--full', '--review']);
    } finally {
      replies.stdin.end();
      expect(await repliesDone).toEqual([0, null]);
    }
  }, 30_000);

  it.runIf(process.platform === 'linux')('holds the shared lock while the backstop applies replies', async () => {
    const { script, options, calls } = dailyFixture({ HOLD_APPLY: '1' });
    const daily = spawn('bash', [script], { ...options, stdio: ['pipe', 'ignore', 'ignore'], timeout: 10_000 });
    const dailyDone = once(daily, 'close');
    try {
      await vi.waitFor(() => expect(calls()[1]?.args[2]).toBe('--apply-replies'), { timeout: 5_000 });
      expect(spawnSync('flock', ['-n', join(options.env.XDG_RUNTIME_DIR, replyLock), 'true'], { timeout: 5_000 }).status).toBe(1);
    } finally {
      daily.stdin.end();
      await dailyDone;
    }
    expect(await dailyDone).toEqual([0, null]);
    expect(calls().slice(0, 3).map(({ args }) => args[2])).toEqual(['--full', '--apply-replies', '--review']);
  }, 30_000);

  it('skips the reply backstop and review without a review model and still publishes the store', () => {
    const { result, calls, store } = daily({ LEEBOARD_BOSUN_REVIEW_MODEL: '' });
    expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(calls.map(({ program }) => program)).toEqual(['node', 'git', 'git', 'git', 'git']);
    expect(calls[0]!.args[2]).toBe('--full');
    expect(calls.slice(1).map(({ args }) => args[0])).toEqual(['add', 'diff', 'commit', 'push']);
    expect(calls.slice(1).every(({ cwd }) => cwd === store)).toBe(true);
  });

  it.each([
    ['unchanged request', { REVIEW_JSON: '{"requestChanged":false,"requestId":"request-1"}' }, 0, false],
    ['malformed JSON', { REVIEW_JSON: 'not JSON' }, 0, false],
    ['failed review', { REVIEW_STATUS: '4' }, 4, false],
    ['maintenance and review fail', { FIRST_STATUS: '3', REVIEW_STATUS: '4' }, 3, false],
    ['failed reply backstop, successful review', { APPLY_STATUS: '5' }, 5, true],
    ['reply backstop and review fail', { APPLY_STATUS: '5', REVIEW_STATUS: '4' }, 5, false],
    ['all passes fail', { FIRST_STATUS: '3', APPLY_STATUS: '5', REVIEW_STATUS: '4' }, 3, false],
    ['failed full, successful review, failed notifier', { FIRST_STATUS: '3', NOTIFY_STATUS: '9' }, 3, true],
    ['failed notifier alone', { NOTIFY_STATUS: '9' }, 0, true],
  ] as const)('preserves status and git sequence for %s', (_description, env, status, notified) => {
    const { result, calls } = daily(env);
    expect(result.status, result.stderr).toBe(status);
    expect(calls.some(({ program }) => program === 'systemctl')).toBe(false);
    expect(calls.slice(0, 3).map(({ args }) => args[2])).toEqual(['--full', '--apply-replies', '--review']);
    expect(calls.some(({ program }) => program === 'notify-send')).toBe(notified);
    expect(calls.filter(({ program }) => program === 'git').map(({ args }) => args[0])).toEqual(['add', 'diff', 'commit', 'push']);
  });
});

const deployRequest = 'request-owner-decisions-1234';

function repliesJob(overrides: NodeJS.ProcessEnv = {}) {
  const store = tempDir();
  const bin = tempDir();
  const callsFile = join(bin, 'calls.jsonl');
  for (const program of ['node', 'git', 'notify-send', 'date']) {
    writeFileSync(join(bin, program), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
const program = ${JSON.stringify(program)};
const env = process.env;
appendFileSync(env.CALLS_FILE, JSON.stringify({ program, args, cwd: process.cwd() }) + '\\n');
if (program === 'git') process.exit(args[0] === 'diff' ? Number(env.DIFF_STATUS ?? 1) : 0);
if (program === 'notify-send') process.exit(Number(env.NOTIFY_STATUS ?? 0));
if (program === 'date') { console.log('2026-10-18'); process.exit(0); }
if (args[0] === '-e') {
  process.exit(require('node:child_process').spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1);
}
console.log(env.RESULT_JSON);
process.exit(Number(env.CLI_STATUS ?? 0));
`, { mode: 0o755 });
  }
  const result = spawnSync(join(deploy, 'bosun-replies.sh'), {
    cwd: bin, encoding: 'utf8', timeout: 5_000,
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS_FILE: callsFile, LEEBOARD_HOME: store,
      LEEBOARD_BOSUN_REVIEW_MODEL: 'separate review model', LEEBOARD_BOSUN_REVIEW_RUNNER: 'codex',
      LEEBOARD_BOSUN_REVIEW_THINKING: 'high',
      RESULT_JSON: JSON.stringify({ requestChanged: true, applied: true, requestId: deployRequest }),
      ...overrides,
    },
  });
  const calls: { program: string; args: string[]; cwd: string }[] = existsSync(callsFile)
    ? readFileSync(callsFile, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line)) : [];
  return { result, calls, store };
}

describe('reply path deployment', () => {
  function installer() {
    const config = tempDir();
    const bin = tempDir();
    const calls = join(bin, 'calls');
    const units = join(config, 'systemd', 'user');
    const oldTimer = join(units, 'leeboard-bosun-replies.timer');
    writeFileSync(join(bin, 'systemctl'), `#!/bin/sh
if [ "$*" = '--user disable --now leeboard-bosun-replies.timer' ]; then
  [ -e "$OLD_TIMER" ] || [ -L "$OLD_TIMER" ] || exit 1
  if [ "$UNLINK_TIMER" = 1 ]; then rm -- "$OLD_TIMER" || exit 1; fi
fi
printf '%s\\n' "$*" >> "$CALLS_FILE"
`, { mode: 0o755 });
    const install = (store = '', unlinkTimer = false) => {
      const result = spawnSync(join(deploy, 'install-units.sh'), {
        cwd: config, encoding: 'utf8', timeout: 5_000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS_FILE: calls, XDG_CONFIG_HOME: config,
          OLD_TIMER: oldTimer, UNLINK_TIMER: unlinkTimer ? '1' : '0', LEEBOARD_HOME: store },
      });
      expect(result.status, result.stderr).toBe(0);
      return readFileSync(calls, 'utf8');
    };
    return { config, units, oldTimer, install };
  }

  it('installs both services, the daily timer and the reply path, then reloads without enabling them', () => {
    const { units, install } = installer();
    expect(install()).toBe('--user daemon-reload\n');
    expect(readdirSync(units).sort()).toEqual([
      'leeboard-bosun-replies.path', 'leeboard-bosun-replies.service', 'leeboard-bosun.service', 'leeboard-bosun.timer',
    ]);
    const path = readFileSync(join(units, 'leeboard-bosun-replies.path'), 'utf8');
    const [, watch, pathInstall] = path.split(/^\[(?:Path|Install)\]\n/m).map((part) => part.trim().split('\n'));
    expect(watch).toEqual([`PathChanged=${process.env.HOME}/.leeboard/state/bosun/reply-waiting.json`, 'Unit=leeboard-bosun-replies.service']);
    expect(pathInstall).toEqual(['WantedBy=paths.target']);
    const service = readFileSync(join(units, 'leeboard-bosun-replies.service'), 'utf8');
    const [, unitSettings, serviceSettings] = service.split(/^\[(?:Unit|Service)\]\n/m).map((part) => part.trim().split('\n'));
    for (const line of ['StartLimitBurst=4', 'StartLimitIntervalSec=2h']) expect(unitSettings).toContain(line);
    for (const line of ['Type=oneshot', 'Nice=19', 'IOSchedulingClass=idle', 'EnvironmentFile=-%h/.config/leeboard/bosun.env',
      `ExecStart=flock %t/${replyLock} ${replyScript}`, 'TimeoutStartSec=35min', 'Restart=on-failure', 'RestartSec=10min']) {
      expect(serviceSettings).toContain(line);
    }
    expect(service).not.toMatch(/^(?:RuntimeDirectory|ExecStartPre)=/m);
    const dailyService = readFileSync(join(units, 'leeboard-bosun.service'), 'utf8');
    expect(dailyService.split('\n')).toContain('TimeoutStartSec=105min');
  });

  it('renders a nonexistent relative store as an absolute watch path with literal special characters', () => {
    const { config, units, install } = installer();
    install('custom store & | \\ %h');
    const path = readFileSync(join(units, 'leeboard-bosun-replies.path'), 'utf8');
    expect(path.split('\n')).toContain(`PathChanged=${config}/custom store & | \\ %%h/state/bosun/reply-waiting.json`);
  });

  it.each(['file', 'dangling symlink', 'symlink removed by systemctl'])('disables the old timer (%s) before reloading', (kind) => {
    const { config, units, oldTimer, install } = installer();
    mkdirSync(units, { recursive: true });
    const target = join(config, 'linked.timer');
    const removedOnDisable = kind === 'symlink removed by systemctl';
    if (kind === 'file') writeFileSync(oldTimer, '[Timer]\n');
    else {
      if (removedOnDisable) writeFileSync(target, '[Timer]\n');
      symlinkSync(target, oldTimer);
    }
    expect(install('', removedOnDisable)).toBe('--user disable --now leeboard-bosun-replies.timer\n--user daemon-reload\n');
    expect(readdirSync(units)).not.toContain('leeboard-bosun-replies.timer');
    expect(existsSync(join(units, 'leeboard-bosun-replies.path'))).toBe(true);
    if (removedOnDisable) expect(existsSync(target)).toBe(true);
  });

  it('starts nothing when disabled and only the CLI when idle', () => {
    const disabled = repliesJob({ LEEBOARD_BOSUN_REVIEW_MODEL: '' });
    expect(disabled.result).toMatchObject({ status: 0, stdout: '' });
    expect(disabled.calls).toEqual([]);
    const { result, calls } = repliesJob({ RESULT_JSON: idle.trimEnd(), LEEBOARD_BOSUN_REVIEW_RUNNER: '', LEEBOARD_BOSUN_REVIEW_THINKING: '' });
    expect(result).toMatchObject({ status: 0, stdout: idle });
    expect(calls.map(({ program, args }) => [program, args])).toEqual([
      ['node', [CLI, 'bosun', '--apply-replies', '--json', '--timeout', '30', '--runner', 'pi', '--model', 'separate review model']],
    ]);
  });

  it.each(['0', '9'])('publishes a confirmed result even if the notifier exits %s', (notify) => {
    const { result, calls, store } = repliesJob({ NOTIFY_STATUS: notify });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ requestChanged: true, applied: true, requestId: deployRequest });
    expect(calls.map(({ program }) => program)).toEqual(['node', 'node', 'notify-send', 'git', 'git', 'date', 'git', 'git']);
    expect(calls[0]!.args).toEqual([CLI, 'bosun', '--apply-replies', '--json', '--timeout', '30', '--runner', 'codex',
      '--model', 'separate review model', '--thinking', 'high']);
    expect(calls[2]!.args).toEqual(['Bosun owner replies', `Request: ${deployRequest}`]);
    expect(calls.slice(3).every(({ cwd }) => cwd === store)).toBe(true);
    expect(calls.filter(({ program }) => program === 'git').map(({ args }) => args)).toEqual([
      ['add', '-A'], ['diff', '--cached', '--quiet'], ['commit', '-q', '-m', 'Bosun owner replies 2026-10-18'], ['push', '-q'],
    ]);
  });

  it('notifies only for the first capped skip without staging the store', () => {
    const reason = 'giving up after 3 failed attempts on this reply';
    for (const notify of [true, false]) {
      const { result, calls } = repliesJob({ NOTIFY_STATUS: '9',
        RESULT_JSON: JSON.stringify({ skipped: true, reason, requestId: deployRequest, notify }) });
      expect(result.status, result.stderr).toBe(0);
      expect(calls.map(({ program }) => program)).toEqual(notify ? ['node', 'node', 'notify-send'] : ['node', 'node']);
      if (notify) expect(calls[2]!.args).toEqual(['Bosun owner replies', `Giving up after 3 failed attempts. Request: ${deployRequest}`]);
    }
  });

  it.each([
    ['unclear-only receipt', { RESULT_JSON: JSON.stringify({ requestChanged: true, applied: false, requestId: deployRequest }) },
      0, ['node', 'node', 'git', 'git', 'date', 'git', 'git']],
    ['unchanged request', { RESULT_JSON: JSON.stringify({ requestChanged: false, applied: false, requestId: deployRequest }) },
      0, ['node', 'node']],
    ['failed CLI', { CLI_STATUS: '4' }, 4, ['node']],
    ['empty staged diff', { DIFF_STATUS: '0' }, 0, ['node', 'node', 'notify-send', 'git', 'git']],
  ] as const)('runs only the needed commands for %s', (_description, env, status, programs) => {
    const { result, calls } = repliesJob(env);
    expect(result.status, result.stderr).toBe(status);
    expect(calls.map(({ program }) => program)).toEqual(programs);
  });
});
