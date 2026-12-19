import { decisionEntryIds, loggedReplies, parseRequestReplies, requestIdsIn } from './bosun/owner-replies.js';
import type { Author, Entry, Harness } from './entry.js';
import { EXIT, LeeboardError } from './errors.js';
import type { LogLine } from './log.js';

export type PolicyEntry = Pick<Entry, 'id' | 'kind' | 'author'>;

export type EntryAction = 'create' | 'release' | 'ack' | 'close' | 'reply' | 'revoke' | 'supersede' | 'revise';

export type PolicyAction =
  | { action: EntryAction; entry: PolicyEntry }
  | { action: 'purge' | 'project-remove' | 'project-rename' };

const OWNER_ONLY_HARNESS_DENY: readonly Harness[] = ['bosun', 'helmraiser', 'external'];
const UNATTENDED_RUNNERS: readonly Harness[] = ['helmraiser'];
const OWNER_REVIEW: readonly string[] = ['claude-code', 'pi', 'funkyoctopus', 'user'];
const APPLY_SESSION = /^apply-\d{8}T\d{6}Z-[0-9a-f]{8}(?:-finish)?$/;

interface RevokeEvidence {
  reason: string;
  findExact: (id: string) => Entry | undefined;
  logLines: () => readonly LogLine[];
}

function citesOwnerReply(evidence: RevokeEvidence, targetId: string): boolean {
  return requestIdsIn(evidence.reason).some((id) => {
    const entry = evidence.findExact(id);
    if (entry?.kind !== 'request' || entry.status !== 'active' || entry.author.harness !== 'bosun') return false;
    const { decisions, replies } = parseRequestReplies(entry.body);
    return decisionEntryIds(decisions).includes(targetId)
      && loggedReplies(evidence.logLines(), id, replies.filter(showsOwnerReview)).some(({ stale }) => !stale);
  });
}

/**
 * Helmraiser may not create or touch holds or grants, and may only revoke, supersede or
 * revise entries written by its own non-null session. Only a Bosun apply run can revoke
 * user-stated entries, and it needs a cited active request with a logged owner reply.
 * An external author (a tool writing for an outside person) may only create requests,
 * never user-stated. Bosun, Helmraiser and external authors may not purge entries,
 * remove projects or rename projects.
 * Callers still validate applicability and perform changes.
 */
export function requirePermission(identity: Author, request: PolicyAction, revokeEvidence?: RevokeEvidence): void {
  if (!('entry' in request)) {
    const { action } = request;
    const harness = identity.harness;
    if (harness !== null && OWNER_ONLY_HARNESS_DENY.includes(harness)) {
      const operation = { purge: 'purge entries', 'project-remove': 'remove projects', 'project-rename': 'rename projects' }[action];
      throw new LeeboardError(`${harness} may not ${operation}; ask the owner or an interactive session`, EXIT.NOT_PERMITTED);
    }
    return;
  }

  const { action, entry } = request;
  if (identity.harness === 'external') requireExternalPermission(identity, action, entry);
  const protectedKind = entry.kind === 'hold' || entry.kind === 'grant';
  const unattendedRunner = identity.harness !== null && UNATTENDED_RUNNERS.includes(identity.harness);
  if (action === 'create') {
    // Holds and grants gate and authorise work, so an unattended worker never places them.
    if (unattendedRunner && protectedKind) {
      throw new LeeboardError(
        `Unattended runner workers (Helmraiser) cannot create a ${entry.kind}; ask the owner or an interactive session (write a request instead)`,
        EXIT.NOT_PERMITTED,
      );
    }
    return;
  }
  if (identity.harness === 'bosun' && action === 'revoke' && entry.author.origin === 'user-stated') {
    if (identity.session !== null && APPLY_SESSION.test(identity.session)
      && revokeEvidence && citesOwnerReply(revokeEvidence, entry.id)) return;
    throw new LeeboardError(
      `cannot revoke ${entry.id}: Bosun may not revoke a user-stated entry; supersede it or flag it in the report`,
      EXIT.NOT_PERMITTED,
    );
  }
  if (!unattendedRunner || !(action === 'release' || action === 'revoke' || action === 'supersede' || action === 'revise')) return;

  const ownsEntry = identity.session !== null && entry.author.session === identity.session;
  if (protectedKind || (action !== 'release' && !ownsEntry)) {
    throw new LeeboardError(
      `cannot ${action} ${entry.id}: unattended runner workers (Helmraiser) are not permitted; ask the owner or use an interactive session`,
      EXIT.NOT_PERMITTED,
    );
  }
}

function requireExternalPermission(identity: Author, action: EntryAction, entry: PolicyEntry): void {
  const refuse = (message: string) => {
    throw new LeeboardError(`${message}; ask the owner or an interactive session`, EXIT.NOT_PERMITTED);
  };
  if (action !== 'create') refuse(`cannot ${action} ${entry.id}: external authors may only create requests`);
  if (entry.kind !== 'request') refuse(`external authors may only create requests, not a ${entry.kind}`);
  if (identity.origin === 'user-stated') refuse('external authors may not write user-stated entries');
}

/** Anonymous and unattended callers do not see the owner's review digest. */
export function showsOwnerReview(identity: { harness: string | null }): boolean {
  return identity.harness !== null && OWNER_REVIEW.includes(identity.harness);
}
