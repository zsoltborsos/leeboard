import { fileURLToPath } from 'node:url';
import { type Entry, serializeEntry } from '../entry.js';
import type { PendingOwnerReplies } from './owner-decisions.js';
import { decisionEntryIds } from './owner-replies.js';
import { fenced } from './prompt.js';
import { sections } from './review-prompt.js';

export const APPLY_PROMPT_TEMPLATE = fileURLToPath(new URL('../../bosun/apply-prompt.md', import.meta.url));

function hasTitle(question: string, title: string): boolean {
  const literal = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, 'iu').test(question);
}

function decisionEvidence(question: string, entries: Entry[], requestId: string): string[] {
  const describe = (matches: Entry[], label: string) => {
    if (matches.length !== 1) return `${label}: ${matches.length === 0 ? 'no matching entry' : 'ambiguous entry'}`;
    const match = matches[0]!;
    return match.id === requestId ? `[${requestId}] See the Decisions request summary above.` : serializeEntry(match);
  };
  const ids = decisionEntryIds(question);
  if (ids.length > 0) return ids.map((id) => describe(entries.filter((entry) => entry.id === id), id));

  let matches = entries.filter((entry) => hasTitle(question, entry.title));
  if (matches.length === 0) {
    // A review may phrase “Use X” as “Keep or drop X rule?”. Match the whole question,
    // not a fuzzy substring of the title, and still require a unique result.
    const lower = question.toLowerCase();
    matches = entries.filter(({ kind, title }) => /^use /i.test(title)
      && lower === `keep or drop ${title.slice(4).toLowerCase()} ${kind}?`);
  }
  return [describe(matches, 'Decision target')];
}

export function renderApplyPrompt(template: string, batch: Pick<PendingOwnerReplies, 'request' | 'decisions' | 'replies'>, entries: Entry[]): {
  prompt: string; questionCount: number;
} {
  const { request, decisions, replies } = batch;
  // The nightly writer puts its one-line questions first, followed by an optional overflow note.
  const questions: string[] = [];
  for (const line of decisions.split('\n')) {
    const question = /^- (\S.*)$/.exec(line)?.[1];
    if (!question) break;
    questions.push(question);
  }
  const prompt = [
    template.trimEnd(), '# Evidence for this run',
    '## Decisions request', fenced(`[${request.id}] ${request.title}\nTo: ${request.to}\n\n${decisions}`),
    '## Numbered questions', fenced(questions.map((question, i) => `${i + 1}. ${question}`).join('\n') || 'none'),
    '## New eligible owner replies',
    ...replies.map(({ timestamp, harness, session, text }) => fenced(`Reply (${timestamp}, ${harness}/${session})\n${text}`)),
    '## Entries named by the questions',
    ...questions.map((question, i) =>
      `### Question ${i + 1}\n\n${decisionEvidence(question, entries, request.id).map(fenced).join('\n')}`),
  ].join('\n\n').trimEnd() + '\n';
  return { prompt, questionCount: questions.length };
}

export interface ApplyReport {
  appliedText: string;
  unclearText: string;
  applied: boolean;
  allApplied: boolean;
  empty?: true;
}

export function parseApplyReport(report: string, questionCount: number): ApplyReport | null {
  if (report.trim() === 'Applied.') {
    return { appliedText: 'none', unclearText: '> Applied.\n\nThe runner did not identify which decisions it applied.',
      applied: false, allApplied: false };
  }
  const found = sections(report);
  const appliedSection = found.get('Applied');
  const unclearSection = found.get('Unclear');
  if (!appliedSection || !unclearSection) return null;
  const seen = new Set<number>();
  for (const text of [appliedSection, unclearSection]) {
    const lines = text.split('\n').filter((line) => line.trim() !== '');
    if (lines.length === 0) return null;
    if (lines.length === 1 && lines[0] === 'none') continue;
    for (const line of lines) {
      const bullet = /^- ([1-9]\d*):[ \t]+\S/.exec(line);
      if (!bullet) return null;
      const number = Number(bullet[1]);
      if (number > questionCount || seen.has(number)) return null;
      seen.add(number);
    }
  }
  const appliedText = appliedSection.trim();
  const unclearText = unclearSection.trim();
  const applied = appliedText !== 'none';
  if (seen.size !== questionCount) {
    if (applied || unclearText !== 'none') return null;
    return { appliedText, unclearText, applied: false, allApplied: false, empty: true };
  }
  return { appliedText, unclearText, applied, allApplied: applied && unclearText === 'none' };
}
