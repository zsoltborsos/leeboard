import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Entry } from '../src/entry.js';
import { parseDecisions, readLatestFullReviewSections, renderReviewPrompt, REVIEW_PROMPT_TEMPLATE } from '../src/bosun/review-prompt.js';
import { finishOwnerReview, readOpenDecisionsRequest } from '../src/bosun/owner-decisions.js';
import { createEntry, replyToRequest } from '../src/change.js';
import type { Ctx } from '../src/context.js';
import { logSize, readLogSince, readReviewCursor, writeReviewCursor } from '../src/log.js';
import { findEntry, readRevision, scopeDir, writeEntry } from '../src/store.js';
import { CLI, fakeRunnerBin, requireBuild, sampleEntry, tempDir } from './helpers.js';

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
  return { ...w, run, review, runnerLog, script };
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
  });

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
  });

  it('loads the review command only in the review branch of the built dispatch', () => {
    const dispatch = readFileSync(join(dirname(CLI), 'commands', 'bosun.js'), 'utf8');
    expect(dispatch).toContain("await import('./bosun-review.js')");
    expect(dispatch).not.toMatch(/^import\s+.*bosun-review\.js/m);
  });
});
