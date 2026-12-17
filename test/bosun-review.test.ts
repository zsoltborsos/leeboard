import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDecisions, readLatestFullReviewSections, renderReviewPrompt, REVIEW_PROMPT_TEMPLATE } from '../src/bosun/review-prompt.js';
import { sampleEntry, tempDir } from './helpers.js';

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
