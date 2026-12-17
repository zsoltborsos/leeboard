import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDecisions, readLatestFullReviewSections, renderReviewPrompt, REVIEW_PROMPT_TEMPLATE } from '../src/bosun/review-prompt.js';
import { finishOwnerReview, readOpenDecisionsRequest } from '../src/bosun/owner-decisions.js';
import { createEntry, replyToRequest } from '../src/change.js';
import type { Ctx } from '../src/context.js';
import { logSize, readLogSince, readReviewCursor, writeReviewCursor } from '../src/log.js';
import { findEntry, readRevision } from '../src/store.js';
import { sampleEntry, tempDir } from './helpers.js';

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
    expect(JSON.parse(readFileSync(pointer, 'utf8'))).toEqual({ requestId: id });
    expect(readReviewCursor(home)).toBe(cutoff);
    expect(readLogSince(home, cutoff).lines).toMatchObject([{ id, event: 'created' }]);
    const seen = logSize(home);
    writeReviewCursor(home, seen);
    expect(finishOwnerReview(finish, 'any', decisions, cutoff)).toEqual({ requestId: id, requestChanged: false });
    expect(logSize(home)).toBe(seen);
    expect(readReviewCursor(home)).toBe(seen);
  });

  it('rereads live replies on revision, retaining the entire tail and original target', () => {
    const { home, owner, finish } = world();
    const { requestId: id } = finishOwnerReview(finish, 'any', ask('First question?'), 0);
    replyToRequest(owner, id!, 'First reply\n\nA second paragraph');
    const snapshot = readOpenDecisionsRequest(home, finish.now)!;
    const cutoff = logSize(home);
    const current = replyToRequest(owner, id!, 'Late reply');
    const tail = current.body.slice(current.body.indexOf('## Reply ('));
    expect(snapshot.body).not.toContain('Late reply');
    expect(finishOwnerReview(finish, 'project:other', ask('New question?', 'Another?'), cutoff))
      .toEqual({ requestId: id, requestChanged: true });
    expect(findEntry(home, id!)).toMatchObject({
      to: 'any', title: 'Owner decisions (2)', body: `- New question?\n- Another?\n\n${tail}`,
    });
    expect(readRevision(home, id!, 0)?.before.body).toBe(current.body);
    expect(readReviewCursor(home)).toBe(cutoff);
    expect(readLogSince(home, cutoff).lines).toMatchObject([{ event: 'updated' }, { event: 'revised' }]);
    expect(finishOwnerReview(finish, 'any', none, logSize(home))).toEqual({ requestId: id, requestChanged: false });
    expect(findEntry(home, id!).status).toBe('active');
    expect(readReviewCursor(home)).toBe(logSize(home));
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
    expect(JSON.parse(readFileSync(pointer, 'utf8'))).toEqual({ requestId: id });
    expect(findEntry(home, id!)).toMatchObject({ status: 'done', body: expect.stringMatching(/\nNo decisions left\n$/) });
    expect(findEntry(home, unrelated.id)).toEqual(unrelated);
    expect(readReviewCursor(home)).toBe(cutoff);
    expect(readLogSince(home, cutoff).lines).toMatchObject([{ id, event: 'status', status: 'done' }]);
    expect(finishOwnerReview(finish, 'any', none, logSize(home))).toEqual({ requestId: null, requestChanged: false });
    expect(JSON.parse(readFileSync(pointer, 'utf8'))).toEqual({ requestId: id });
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
