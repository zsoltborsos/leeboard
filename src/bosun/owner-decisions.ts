import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { changeStore, createEntry } from '../change.js';
import type { Ctx } from '../context.js';
import { type Entry, isActive } from '../entry.js';
import { isOwnerReviewFinishSession, readReviewCursor, writeReviewCursor } from '../log.js';
import { listEntries, writeFileAtomic } from '../store.js';
import type { Decisions } from './review-prompt.js';

const pointerPath = (home: string) => join(home, 'state', 'bosun', 'owner-review.json');

function readPointer(home: string): string | null {
  try {
    const { requestId } = JSON.parse(readFileSync(pointerPath(home), 'utf8')) as { requestId?: unknown };
    return typeof requestId === 'string' ? requestId : null;
  } catch {
    return null;
  }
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
  return resolveRequest(listEntries(home), readPointer(home), now);
}

/** Keep all replies verbatim from the first lifecycle reply heading. */
function replyTail(body: string): string {
  const index = body.search(/^## Reply \([^\n]*\)$/m);
  return index < 0 ? '' : body.slice(index);
}

export interface OwnerReviewDelivery {
  requestId: string | null;
  requestChanged: boolean;
}

export function finishOwnerReview(actor: Ctx, target: string, decisions: Decisions, cutoff: number): OwnerReviewDelivery {
  const { home, now } = actor;
  return changeStore(actor, (store) => {
    const pointer = readPointer(home);
    // A reply may have arrived while the model was running. Use only this locked read.
    const request = resolveRequest(store.entries(), pointer, now);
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
    if (requestId !== null && requestId !== pointer) {
      writeFileAtomic(pointerPath(home), JSON.stringify({ requestId }) + '\n');
    }
    if (readReviewCursor(home) <= cutoff) writeReviewCursor(home, cutoff);
    return { requestId, requestChanged };
  });
}
