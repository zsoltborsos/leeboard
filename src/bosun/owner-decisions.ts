import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { changeStore, createEntry } from '../change.js';
import type { Ctx } from '../context.js';
import { type Entry, isActive } from '../entry.js';
import { isOwnerReviewFinishSession, readLogSince, readReviewCursor, writeReviewCursor } from '../log.js';
import { showsOwnerReview } from '../policy.js';
import { listEntries, readEntry, writeFileAtomic } from '../store.js';
import type { ApplyReport } from './apply-prompt.js';
import { FULL_REQUEST_ID, loggedReplies, parseRequestReplies, REPLY_TIMESTAMP, type RequestReply } from './owner-replies.js';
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
  failedReply?: ReplyWatermark;
  failedAttempts?: number;
  failureReported?: true;
}

type UncheckedWatermark = { timestamp?: unknown; ordinal?: unknown } | null;

function readWatermark(value: UncheckedWatermark | undefined): ReplyWatermark | undefined {
  const { timestamp, ordinal } = value ?? {};
  return typeof timestamp === 'string' && REPLY_TIMESTAMP.test(timestamp)
    && typeof ordinal === 'number' && Number.isSafeInteger(ordinal) && ordinal > 0 ? { timestamp, ordinal } : undefined;
}

function readPointer(home: string): ReviewPointer {
  try {
    const state = JSON.parse(readFileSync(pointerPath(home), 'utf8')) as {
      requestId?: unknown; cutoff?: unknown; lastAppliedReply?: UncheckedWatermark;
      failedReply?: UncheckedWatermark; failedAttempts?: unknown; failureReported?: unknown;
    } | null;
    const cutoff = state?.cutoff;
    const attempts = state?.failedAttempts;
    return {
      requestId: typeof state?.requestId === 'string' ? state.requestId : null,
      cutoff: typeof cutoff === 'number' && Number.isSafeInteger(cutoff) && cutoff >= 0 ? cutoff : undefined,
      lastAppliedReply: readWatermark(state?.lastAppliedReply),
      failedReply: readWatermark(state?.failedReply),
      failedAttempts: typeof attempts === 'number' && Number.isSafeInteger(attempts) && attempts > 0 ? attempts : undefined,
      failureReported: state?.failureReported === true ? true : undefined,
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

/** Signal the reply check after a successful, logged CLI reply. */
export function markOwnerReplyWaiting(ctx: Ctx, replied: Entry): string | undefined {
  if (!showsOwnerReview(ctx.identity) || !isManagedRequest(replied, ctx.now)) return;
  try {
    if (readOpenDecisionsRequest(ctx.home, ctx.now)?.id !== replied.id) return;
    writeFileAtomic(join(ctx.home, 'state', 'bosun', 'reply-waiting.json'),
      JSON.stringify({ requestId: replied.id, ts: replied.updated }) + '\n');
  } catch (error) {
    return `lb: warning: could not write reply-waiting.json: ${error instanceof Error ? error.message : String(error)}\n`;
  }
}

export type OwnerReply = RequestReply & ReplyWatermark;

export interface PendingOwnerReplies {
  request: Entry;
  decisions: string;
  replies: OwnerReply[];
  /** Include consumed headings so each can claim its own log event in body order. */
  allReplies: OwnerReply[];
}

function isNewer(reply: ReplyWatermark, last: ReplyWatermark | undefined): boolean {
  return !last || reply.timestamp > last.timestamp || (reply.timestamp === last.timestamp && reply.ordinal > last.ordinal);
}

function pendingForPointer(home: string, now: Date, pointer: ReviewPointer): PendingOwnerReplies | null {
  const { requestId, lastAppliedReply } = pointer;
  if (!requestId || !FULL_REQUEST_ID.test(requestId)) return null;
  const request = readEntry(home, 'global', requestId);
  if (!request || request.id !== requestId || request.scope !== 'global' || !isManagedRequest(request, now)) return null;
  return pendingInRequest(request, lastAppliedReply);
}

function pendingInRequest(request: Entry, lastAppliedReply: ReplyWatermark | undefined): PendingOwnerReplies | null {
  const parsed = parseRequestReplies(request.body);
  const ordinals = new Map<string, number>();
  const allReplies: OwnerReply[] = [];
  for (const reply of parsed.replies) {
    if (!showsOwnerReview(reply)) continue;
    const ordinal = (ordinals.get(reply.timestamp) ?? 0) + 1;
    ordinals.set(reply.timestamp, ordinal);
    allReplies.push({ ...reply, ordinal });
  }
  const replies = allReplies.filter((reply) => isNewer(reply, lastAppliedReply));
  return replies.length ? { request, decisions: parsed.decisions, replies, allReplies } : null;
}

export function confirmPendingReplies(home: string, batch: PendingOwnerReplies): { reply: OwnerReply; stale: boolean }[] {
  const pending = new Set(batch.replies);
  return loggedReplies(readLogSince(home, 0).lines, batch.request.id, batch.allReplies)
    .filter(({ reply }) => pending.has(reply));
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
    const pending = request && pendingInRequest(request, request.id === last.requestId ? last.lastAppliedReply : undefined);
    // Keep the questions the owner answered while a confirmed reply is pending.
    const frozen = pending && confirmPendingReplies(home, pending).length > 0;
    const { questions, omitted } = decisions;
    if (!frozen && questions.length > 0) {
      const tail = request ? replyTail(request.body) : '';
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
    } else if (!frozen && request) {
      store.closeRequest(request.id, 'No decisions left');
      requestChanged = true;
    }
    const pointedId = requestId ?? last.requestId;
    writePointer(home, { ...(pointedId === last.requestId ? last : {}), requestId: pointedId, cutoff });
    if ((!frozen || questions.length === 0) && readReviewCursor(home) <= cutoff) writeReviewCursor(home, cutoff);
    return { requestId, requestChanged };
  });
}

export interface ApplyDelivery {
  requestId: string;
  requestChanged: boolean;
  closed: boolean;
  applied: boolean;
}

function matchingPending(actor: Ctx, pointer: ReviewPointer, batch: PendingOwnerReplies): PendingOwnerReplies | null {
  if (pointer.requestId !== batch.request.id || batch.replies.length === 0) return null;
  const current = pendingForPointer(actor.home, actor.now, pointer);
  if (!current || !batch.replies.every((reply) => current.replies.some((candidate) =>
    candidate.timestamp === reply.timestamp && candidate.ordinal === reply.ordinal && candidate.harness === reply.harness
    && candidate.session === reply.session && candidate.text === reply.text))) return null;
  return current;
}

function newestReply(batch: PendingOwnerReplies): ReplyWatermark {
  const { timestamp, ordinal } = batch.replies.reduce((latest, reply) => isNewer(reply, latest) ? reply : latest);
  return { timestamp, ordinal };
}

function sameReply(a: ReplyWatermark, b: ReplyWatermark | undefined): boolean {
  return a.timestamp === b?.timestamp && a.ordinal === b.ordinal;
}

const FAILURE_CAP = 3;
export const APPLY_FAILURE_REASON = `giving up after ${FAILURE_CAP} failed attempts on this reply`;

export function recordApplyFailure(actor: Ctx, batch: PendingOwnerReplies): void {
  const latest = newestReply(batch);
  changeStore(actor, () => {
    const pointer = readPointer(actor.home);
    if (!matchingPending(actor, pointer, batch) || (pointer.failedReply && isNewer(pointer.failedReply, latest))) return;
    const attempts = sameReply(latest, pointer.failedReply) ? pointer.failedAttempts ?? 0 : 0;
    if (attempts >= FAILURE_CAP) return;
    writePointer(actor.home, { ...pointer, failedReply: latest, failedAttempts: attempts + 1, failureReported: undefined });
  });
}

/** Undefined allows a run; a capped reply surfaces a one-shot alert with the first skip. */
export function checkApplyFailureCap(actor: Ctx, batch: PendingOwnerReplies): { notify: boolean } | undefined {
  const latest = newestReply(batch);
  const capped = (pointer: ReviewPointer) => pointer.requestId === batch.request.id
    && sameReply(latest, pointer.failedReply) && (pointer.failedAttempts ?? 0) >= FAILURE_CAP;
  if (!capped(readPointer(actor.home))) return undefined;
  return changeStore(actor, () => {
    const pointer = readPointer(actor.home);
    if (!capped(pointer) || !matchingPending(actor, pointer, batch)) return undefined;
    if (pointer.failureReported) return { notify: false };
    writePointer(actor.home, { ...pointer, failureReported: true });
    return { notify: true };
  });
}

export function finishApplyReplies(
  actor: Ctx, processed: PendingOwnerReplies, report: ApplyReport, stale: readonly OwnerReply[] = [],
): ApplyDelivery {
  const { home } = actor;
  const requestId = processed.request.id;
  const skipped = { requestId, requestChanged: false, applied: false, closed: false };
  return changeStore(actor, (store) => {
    const pointer = readPointer(home);
    const current = matchingPending(actor, pointer, processed);
    if (!current) return skipped;

    const lastAppliedReply = newestReply(processed);
    const close = report.allApplied && stale.length === 0 && current.decisions === processed.decisions
      && !(current.replies.some((reply) => isNewer(reply, lastAppliedReply))
        && confirmPendingReplies(home, current).some(({ reply }) => isNewer(reply, lastAppliedReply)));
    const staleNotes = stale.map(({ timestamp, ordinal }) =>
      `- Reply ${timestamp} (#${ordinal}): the questions changed after this reply; please answer again`);
    const rephrase = 'Nothing was applied from this reply; please rephrase.';
    const unclear = [report.empty ? rephrase : report.unclearText === 'none' ? '' : report.unclearText, ...staleNotes]
      .filter(Boolean).join('\n\n') || 'none';
    const receipt = report.empty && stale.length === 0 ? rephrase
      : `## Applied\n\n${report.appliedText}\n\n## Unclear\n\n${unclear}`;
    store.replyRequest(requestId, receipt);
    if (close) store.closeRequest(requestId, `All decisions applied for ${requestId}`);
    writePointer(home, { requestId, cutoff: pointer.cutoff, lastAppliedReply });
    return { requestId, requestChanged: true, applied: report.applied, closed: close };
  });
}
