import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { changeStore, createEntry } from '../change.js';
import type { Ctx } from '../context.js';
import { type Entry, isActive } from '../entry.js';
import { isOwnerReviewFinishSession, readReviewCursor, writeReviewCursor } from '../log.js';
import { showsOwnerReview } from '../policy.js';
import { listEntries, readEntry, writeFileAtomic } from '../store.js';
import type { ApplyReport } from './apply-prompt.js';
import { FULL_REQUEST_ID, parseRequestReplies, REPLY_TIMESTAMP, type RequestReply } from './owner-replies.js';
import type { Decisions } from './review-prompt.js';

const pointerPath = (home: string) => join(home, 'state', 'bosun', 'owner-review.json');

interface ReplyWatermark {
  timestamp: string;
  ordinal: number;
}

interface ReviewPointer {
  requestId: string | null;
  cutoff?: number;
  lastAppliedReply?: ReplyWatermark;
}

function readPointer(home: string): ReviewPointer {
  try {
    const state = JSON.parse(readFileSync(pointerPath(home), 'utf8')) as {
      requestId?: unknown; cutoff?: unknown; lastAppliedReply?: { timestamp?: unknown; ordinal?: unknown } | null;
    } | null;
    const cutoff = state?.cutoff;
    const { timestamp, ordinal } = state?.lastAppliedReply ?? {};
    return {
      requestId: typeof state?.requestId === 'string' ? state.requestId : null,
      cutoff: typeof cutoff === 'number' && Number.isSafeInteger(cutoff) && cutoff >= 0 ? cutoff : undefined,
      lastAppliedReply: typeof timestamp === 'string' && REPLY_TIMESTAMP.test(timestamp)
        && typeof ordinal === 'number' && Number.isSafeInteger(ordinal) && ordinal > 0 ? { timestamp, ordinal } : undefined,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { requestId: null };
  }
}

function writePointer(home: string, state: ReviewPointer): void {
  writeFileAtomic(pointerPath(home), JSON.stringify(state) + '\n');
}

function isManagedRequest(entry: Entry, now: Date): boolean {
  return entry.kind === 'request' && isActive(entry, now)
    && entry.author.harness === 'bosun' && isOwnerReviewFinishSession(entry.author.session);
}

function resolveRequest(entries: Entry[], pointer: string | null, now: Date): Entry | null {
  const candidates = entries.filter((entry) => isManagedRequest(entry, now));
  const managed = candidates.find((entry) => entry.id === pointer);
  if (managed) return managed;
  if (candidates.length > 1) throw new Error('multiple active owner decisions requests without a valid pointer');
  return candidates[0] ?? null;
}

export function readOpenDecisionsRequest(home: string, now: Date): Entry | null {
  const { requestId } = readPointer(home);
  return resolveRequest(listEntries(home), requestId, now);
}

export type OwnerReply = RequestReply & ReplyWatermark;

export interface PendingOwnerReplies {
  request: Entry;
  decisions: string;
  replies: OwnerReply[];
}

function isNewer(reply: ReplyWatermark, last: ReplyWatermark | undefined): boolean {
  return !last || reply.timestamp > last.timestamp || (reply.timestamp === last.timestamp && reply.ordinal > last.ordinal);
}

function pendingForPointer(home: string, now: Date, pointer: ReviewPointer): PendingOwnerReplies | null {
  const { requestId, lastAppliedReply } = pointer;
  if (!requestId || !FULL_REQUEST_ID.test(requestId)) return null;
  const request = readEntry(home, 'global', requestId);
  if (!request || request.id !== requestId || request.scope !== 'global' || !isManagedRequest(request, now)) return null;
  const parsed = parseRequestReplies(request.body);
  const ordinals = new Map<string, number>();
  const replies: OwnerReply[] = [];
  for (const reply of parsed.replies) {
    if (!showsOwnerReview(reply)) continue;
    const ordinal = (ordinals.get(reply.timestamp) ?? 0) + 1;
    ordinals.set(reply.timestamp, ordinal);
    const numbered = { ...reply, ordinal };
    if (isNewer(numbered, lastAppliedReply)) replies.push(numbered);
  }
  return replies.length ? { request, decisions: parsed.decisions, replies } : null;
}

/** The idle tick reads only the pointer and, when it names a valid id, one global entry. */
export function readPendingOwnerReplies(home: string, now: Date): PendingOwnerReplies | null {
  return pendingForPointer(home, now, readPointer(home));
}

/** Keep all replies verbatim from the first lifecycle reply heading. */
function replyTail(body: string): string {
  const index = body.search(/^## Reply \([^\n]*\)$/m);
  return index < 0 ? '' : body.slice(index);
}

export interface OwnerReviewDelivery {
  requestId: string | null;
  requestChanged: boolean;
  superseded?: true;
}

export function finishOwnerReview(actor: Ctx, target: string, decisions: Decisions, cutoff: number): OwnerReviewDelivery {
  const { home, now } = actor;
  return changeStore(actor, (store) => {
    const last = readPointer(home);
    if (last.cutoff !== undefined && last.cutoff > cutoff) {
      return { requestId: last.requestId, requestChanged: false, superseded: true };
    }
    // A reply may have arrived while the model was running. Use only this locked read.
    const request = resolveRequest(store.entries(), last.requestId, now);
    let requestId = request?.id ?? null;
    let requestChanged = false;
    const tail = request ? replyTail(request.body) : '';
    const { questions, omitted } = decisions;
    if (questions.length > 0) {
      const title = `Owner decisions (${questions.length})`;
      let body = questions.map((question) => `- ${question}\n`).join('');
      if (omitted > 0) body += `\n${omitted} more ${omitted === 1 ? 'question is' : 'questions are'} in the run report.\n`;
      if (tail) body += '\n' + tail;
      if (!request) {
        requestId = createEntry(actor, { kind: 'request', scope: 'global', to: target, title, body }).id;
        requestChanged = true;
      } else if (title !== request.title || body !== request.body) {
        store.revise(request.id, { title, body });
        requestChanged = true;
      }
    } else if (request && !tail) {
      store.closeRequest(request.id, 'No decisions left');
      requestChanged = true;
    }
    const pointedId = requestId ?? last.requestId;
    writePointer(home, { requestId: pointedId, cutoff, lastAppliedReply: pointedId === last.requestId ? last.lastAppliedReply : undefined });
    if (readReviewCursor(home) <= cutoff) writeReviewCursor(home, cutoff);
    return { requestId, requestChanged };
  });
}

export interface ApplyDelivery {
  requestId: string;
  requestChanged: boolean;
  closed: boolean;
  applied: boolean;
}

export function finishApplyReplies(actor: Ctx, processed: PendingOwnerReplies, report: ApplyReport): ApplyDelivery {
  const { home, now } = actor;
  const requestId = processed.request.id;
  const skipped = { requestId, requestChanged: false, applied: false, closed: false };
  return changeStore(actor, (store) => {
    const pointer = readPointer(home);
    if (pointer.requestId !== requestId || processed.replies.length === 0) return skipped;
    const current = pendingForPointer(home, now, pointer);
    if (!current || !processed.replies.every((reply) => current.replies.some((candidate) =>
      candidate.timestamp === reply.timestamp && candidate.ordinal === reply.ordinal && candidate.harness === reply.harness
      && candidate.session === reply.session && candidate.text === reply.text))) return skipped;

    const { timestamp, ordinal } = processed.replies.reduce((latest, reply) => isNewer(reply, latest) ? reply : latest);
    const lastAppliedReply = { timestamp, ordinal };
    const close = report.allApplied && current.decisions === processed.decisions
      && !current.replies.some((reply) => isNewer(reply, lastAppliedReply));
    store.replyRequest(requestId, `## Applied\n\n${report.appliedText}\n\n## Unclear\n\n${report.unclearText}`);
    if (close) store.closeRequest(requestId, `All decisions applied for ${requestId}`);
    writePointer(home, { ...pointer, lastAppliedReply });
    return { requestId, requestChanged: true, applied: report.applied, closed: close };
  });
}
