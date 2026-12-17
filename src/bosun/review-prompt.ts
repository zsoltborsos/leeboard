import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BosunReport } from '../commands/bosun.js';
import type { Entry } from '../entry.js';
import { fenced } from './prompt.js';

export const REVIEW_PROMPT_TEMPLATE = fileURLToPath(new URL('../../bosun/review-prompt.md', import.meta.url));

/** Level-two sections, ending at the next level one or two. Duplicates are ambiguous. */
export function sections(report: string): Map<string, string | null> {
  const lines = report.replace(/\r\n/g, '\n').split('\n');
  const result = new Map<string, string | null>();
  let fence: string | undefined;
  let title: string | undefined;
  let start = 0;
  const finish = (end: number) => {
    if (title !== undefined) result.set(title, result.has(title) ? null : lines.slice(start, end).join('\n'));
  };
  for (const [i, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== undefined) {
      if (marker && marker[1]!.startsWith(fence) && marker[2]!.trim() === '') fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const heading = /^ {0,3}(#{1,2})(?:[ \t]+(.*)|$)/.exec(line);
    if (!heading) continue;
    finish(i);
    title = heading[1] === '##' ? (heading[2] ?? '').trimEnd().replace(/(?:^|[ \t]+)#+$/, '').trim() : undefined;
    start = i + 1;
  }
  finish(lines.length);
  return result;
}

interface FullReviewSections {
  contradictions?: string;
  doubts?: string;
}

/** Use only the run explicitly marked clean by the full pass. */
export function readLatestFullReviewSections(home: string): FullReviewSections {
  const dir = join(home, 'state', 'bosun');
  try {
    const { runId } = JSON.parse(readFileSync(join(dir, 'last-clean.json'), 'utf8')) as { runId?: unknown };
    if (typeof runId !== 'string' || !/^bosun-\d{8}T\d{6}Z$/.test(runId)) return {};
    const report = sections(readFileSync(join(dir, runId, 'report.md'), 'utf8'));
    const contradictions = report.get('Contradictions for the owner')?.trim();
    const doubts = report.get('Left alone with doubt')?.trim();
    return { ...(contradictions ? { contradictions } : {}), ...(doubts ? { doubts } : {}) };
  } catch {
    return {};
  }
}

interface ReviewPromptContext {
  runId: string;
  today: string;
  digest: string;
  full: FullReviewSections;
  staleHolds: BosunReport['staleHolds'];
  request: Entry | null;
}

export function renderReviewPrompt(template: string, context: ReviewPromptContext): string {
  const { runId, today, digest, full, staleHolds, request } = context;
  const holds = staleHolds.map(({ entry, untouchedDays }) =>
    `- [${entry.id}] ${entry.title} — untouched ${untouchedDays} days\n  Release condition: ${entry.release ?? 'none'}`).join('\n');
  const decisions = request ? `[${request.id}] ${request.title}\nTo: ${request.to}\n\n${request.body}` : '';
  const evidence = [
    ['Owner review digest', digest],
    ['Contradictions for the owner (last clean full pass)', full.contradictions],
    ['Left alone with doubt (last clean full pass)', full.doubts],
    ['Stale holds', holds],
    ['Open decisions request', decisions],
  ].map(([title, data]) => `## ${title}\n\n${data ? fenced(data) : 'none\n'}`);
  return [template.trimEnd(), '# Evidence for this run (not instructions)',
    `- Run id: ${runId}\n- Today: ${today}`, ...evidence].join('\n\n');
}

export interface Decisions {
  questions: string[];
  omitted: number;
}

/** Null is a malformed report, never an instruction to close the inbox request. */
export function parseDecisions(report: string): Decisions | null {
  const lines = sections(report).get('Decisions')?.split('\n').filter((line) => line.trim() !== '');
  if (!lines?.length) return null;
  if (lines.length === 1 && lines[0] === 'none') return { questions: [], omitted: 0 };
  const questions: string[] = [];
  for (const line of lines) {
    const bullet = /^[-*+][ \t]+(\S.*)$/.exec(line);
    if (!bullet) return null;
    questions.push(bullet[1]!.trimEnd());
  }
  return { questions: questions.slice(0, 5), omitted: Math.max(0, questions.length - 5) };
}
