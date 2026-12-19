import { describe, expect, it } from 'vitest';
import { renderApplyPrompt } from '../src/bosun/apply-prompt.js';
import { type Entry, serializeEntry } from '../src/entry.js';
import { sampleEntry } from './helpers.js';

describe('renderApplyPrompt', () => {
  const requestId = 'request-owner-decisions-1234';
  const consumed = 'CONSUMED_REPLY_FIXTURE';
  const fresh = { timestamp: '2026-10-18T02:00:00Z', ordinal: 1, harness: 'pi', session: 'owner', text: 'FRESH_REPLY_FIXTURE' };
  const selfEvidence = [
    '## Entries named by the questions', '', '### Question 1', '',
    '```markdown', `[${requestId}] See the Decisions request summary above.`, '```',
  ].join('\n');

  function renderSelfCitation(question: string, entries: Entry[] = []) {
    const decisions = `- ${question}`;
    const request = sampleEntry({
      id: requestId, kind: 'request', title: 'Owner decisions (1)', to: 'project:leeboard',
      body: `${decisions}\n\n## Reply (2026-10-18T01:00:00Z, pi/owner)\n${consumed}\n\n`
        + `## Reply (${fresh.timestamp}, ${fresh.harness}/${fresh.session})\n${fresh.text}\n`,
    });
    return renderApplyPrompt('Template', { request, decisions, replies: [fresh] }, [{ ...request }, ...entries]);
  }

  it('points an explicit self-ID citation to the summary without repeating any replies', () => {
    const question = `Review ${requestId}?`;
    const { prompt, questionCount } = renderSelfCitation(question);

    expect(prompt).not.toContain(consumed);
    expect(prompt).toContain([
      '## Decisions request', '', '```markdown', `[${requestId}] Owner decisions (1)`,
      'To: project:leeboard', '', `- ${question}`, '```',
    ].join('\n'));
    expect(questionCount).toBe(1);
    expect(prompt).toContain(['## Numbered questions', '', '```markdown', `1. ${question}`, '```'].join('\n'));
    expect(prompt).toContain([
      '## New eligible owner replies', '', '```markdown', 'Reply (2026-10-18T02:00:00Z, pi/owner)', fresh.text, '```',
    ].join('\n'));
    expect(prompt.split(fresh.text)).toHaveLength(2);
    expect(prompt).toContain(selfEvidence);
  });

  it('points a case-insensitive self-title citation to the summary', () => {
    const { prompt } = renderSelfCitation('Review OWNER DECISIONS (1)?');

    expect(prompt).not.toContain(consumed);
    expect(prompt).toContain(selfEvidence);
  });

  it('keeps full evidence for another entry cited in the same question', () => {
    const related = sampleEntry({
      id: 'request-related-entry-2345', kind: 'request', title: 'Related request', to: 'any',
      body: 'Distinct evidence from the related request.',
    });
    const { prompt } = renderSelfCitation(`Review ${requestId} and ${related.id}?`, [related]);

    expect(prompt).not.toContain(consumed);
    expect(prompt).toContain([selfEvidence, '', '```markdown', serializeEntry(related), '```'].join('\n'));
  });
});
