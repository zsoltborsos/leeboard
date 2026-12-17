import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { changeStore } from '../change.js';
import type { Ctx } from '../context.js';
import { type Entry, isActive } from '../entry.js';
import { isOwnerReviewFinishSession, logSize, readLogSince, readReviewCursor, writeReviewCursor } from '../log.js';
import { listEntries, writeFileAtomic } from '../store.js';
import type { Decisions } from './review-prompt.js';

const pointerPath = (home: string) => join(home, 'state', 'bosun', 'owner-review.json');

interface DeliveryPointer {
  requestId: string | null;
  cutoff?: number;
  runOrder?: number;
  pending?: { cutoff: number; runOrder: number; logOffset: number; session: string | null };
}

function readPointerFile(home: string): string | null {
  try { return readFileSync(pointerPath(home), 'utf8'); } catch { return null; }
}

function isOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function deliveredPointer(home: string, bytes: string | null): Omit<DeliveryPointer, 'pending'> {
  let state: Partial<DeliveryPointer> | null = null;
  if (bytes !== null) {
    try { state = JSON.parse(bytes); } catch { /* recover the request by attribution */ }
  }
  const pending = state?.pending;
  // A finish writes its intent before touching the request. Its normal log event
  // proves delivery even if the process could not publish the final pointer.
  if (pending && isOffset(pending.cutoff) && isOffset(pending.logOffset) && typeof pending.session === 'string'
      && isOwnerReviewFinishSession(pending.session)) {
    const receipt = readLogSince(home, pending.logOffset).lines.find((line) => line.kind === 'request'
      && line.harness === 'bosun' && line.session === pending.session
      && (line.event === 'created' || line.event === 'revised' || (line.event === 'status' && line.status === 'done')));
    if (receipt) return {
      requestId: receipt.id, cutoff: pending.cutoff, runOrder: isOffset(pending.runOrder) ? pending.runOrder : undefined,
    };
  }
  return {
    requestId: typeof state?.requestId === 'string' ? state.requestId : null,
    cutoff: isOffset(state?.cutoff) ? state.cutoff : undefined,
    runOrder: isOffset(state?.runOrder) ? state.runOrder : undefined,
  };
}

/** Order runner launches even when they see the same log size or clock tick. */
export function reserveOwnerReviewOrder(ctx: Ctx): number {
  return changeStore(ctx, () => {
    const { home } = ctx;
    const path = join(home, 'state', 'bosun', 'owner-review-order.json');
    let prior: unknown;
    try {
      prior = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      prior = deliveredPointer(home, readPointerFile(home)).runOrder ?? 0;
    }
    if (!isOffset(prior) || prior === Number.MAX_SAFE_INTEGER) throw new Error('invalid owner review run sequence');
    const order = prior + 1;
    writeFileAtomic(path, JSON.stringify(order) + '\n');
    return order;
  });
}

function pointerJson(state: DeliveryPointer): string {
  return JSON.stringify(state) + '\n';
}

function resolveRequest(entries: Entry[], pointer: string | null, now: Date): Entry | null {
  const candidates = entries.filter((entry) => entry.kind === 'request' && isActive(entry, now)
    && entry.author.harness === 'bosun' && isOwnerReviewFinishSession(entry.author.session));
  const managed = candidates.find((entry) => entry.id === pointer);
  if (managed) return managed;
  if (candidates.length > 1) throw new Error('multiple active owner decisions requests without a valid pointer');
  return candidates[0] ?? null;
}

export function readOpenDecisionsRequest(home: string, now: Date): Entry | null {
  const { requestId } = deliveredPointer(home, readPointerFile(home));
  return resolveRequest(listEntries(home), requestId, now);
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
  warning?: string;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function finishOwnerReview(actor: Ctx, target: string, decisions: Decisions, cutoff: number, runOrder: number): OwnerReviewDelivery {
  const { home, now } = actor;
  return changeStore(actor, (store) => {
    const path = pointerPath(home);
    const before = readPointerFile(home);
    const last = deliveredPointer(home, before);
    if (last.cutoff !== undefined && (last.cutoff > cutoff
        || (last.cutoff === cutoff && (last.runOrder ?? 0) > runOrder))) {
      return { requestId: last.requestId, requestChanged: false, superseded: true };
    }

    // A reply may have arrived while the model was running. Use only this locked read.
    const request = resolveRequest(store.entries(), last.requestId, now);
    const tail = request ? replyTail(request.body) : '';
    const { questions, omitted } = decisions;
    let mutate: (() => Entry) | undefined;
    if (questions.length > 0) {
      const title = `Owner decisions (${questions.length})`;
      let body = questions.map((question) => `- ${question}\n`).join('');
      if (omitted > 0) body += `\n${omitted} more ${omitted === 1 ? 'question is' : 'questions are'} in the run report.\n`;
      if (tail) body += '\n' + tail;
      if (!request) {
        mutate = () => store.create({ kind: 'request', scope: 'global', to: target, title, body });
      } else if (title !== request.title || body !== request.body) {
        mutate = () => store.revise(request.id, { title, body });
      }
    } else if (request && !tail) {
      mutate = () => store.closeRequest(request.id, 'No decisions left');
    }

    let requestId = request?.id ?? null;
    if (mutate) {
      const pending = { cutoff, runOrder, logOffset: logSize(home), session: actor.identity.session };
      writeFileAtomic(path, pointerJson({ ...last, pending }));
      try {
        requestId = mutate().id;
      } catch (error) {
        try {
          if (before === null) rmSync(path, { force: true });
          else writeFileAtomic(path, before);
        } catch {
          // If restoring fails too, an intent without a log receipt is ignored.
        }
        throw error;
      }
    }

    const delivery = { requestId, requestChanged: mutate !== undefined };
    const published = pointerJson({ requestId: requestId ?? last.requestId, cutoff, runOrder });
    try {
      if (before !== published || mutate) writeFileAtomic(path, published);
    } catch (error) {
      if (!mutate) throw error;
      return { ...delivery, warning: `owner review delivered; pointer update deferred: ${message(error)}` };
    }
    // The delivery is now committed. Do not report it as an untouched failed run if
    // acknowledging the backlog fails; the next eligible finish can catch up.
    try {
      if (readReviewCursor(home) <= cutoff) writeReviewCursor(home, cutoff);
    } catch (error) {
      return { ...delivery, warning: `owner review recorded; cursor update deferred: ${message(error)}` };
    }
    return delivery;
  }, { rollbackOnLogFailure: true });
}
