import { entryIdsIn, KINDS } from '../entry.js';
import type { LogLine } from '../log.js';

export interface RequestReply {
  timestamp: string;
  harness: string;
  session: string;
  text: string;
}

export const REPLY_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const lifecycleHeading = /^## (Reply|Released|Acknowledged|Closed|Revoked|Expired) \(([^,]+), ([^/\s]+)(?:\/(.*))?\)$/;
const requestIdPattern = 'request-(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?[0-9a-f]{4}';
export const FULL_REQUEST_ID = new RegExp(`^${requestIdPattern}$`);
const sluglessId = new RegExp(`(?<![A-Za-z0-9_-])(?:${KINDS.join('|')})-[0-9a-f]{4}(?![A-Za-z0-9_-])`, 'g');

export function decisionEntryIds(text: string): string[] {
  return [...new Set([...entryIdsIn(text), ...(text.match(sluglessId) ?? [])])];
}

export function requestIdsIn(text: string): string[] {
  return [...new Set(text.match(new RegExp(`(?<![A-Za-z0-9_-])${requestIdPattern}(?![A-Za-z0-9_-])`, 'g')))];
}

/** Lifecycle headings are column-zero and not inside fenced code or block quotes. */
export function parseRequestReplies(body: string): { decisions: string; replies: RequestReply[] } {
  const lines = body.split(/\r?\n/);
  const replies: RequestReply[] = [];
  let decisionsEnd = lines.length;
  let fence: string | undefined;
  let reply: Omit<RequestReply, 'text'> | undefined;
  let start = 0;
  const finish = (end: number) => {
    if (!reply) return;
    const text = lines.slice(start, end).join('\n').trim();
    if (text) replies.push({ ...reply, text });
  };
  for (const [i, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== undefined) {
      if (marker && marker[1]!.startsWith(fence) && marker[2]!.trim() === '') fence = undefined;
      continue;
    }
    if (marker && (!marker[1]!.startsWith('`') || !marker[2]!.includes('`'))) {
      fence = marker[1];
      continue;
    }
    const heading = lifecycleHeading.exec(line);
    if (!heading) continue;
    const [, action, timestamp, harness, session] = heading;
    if (!REPLY_TIMESTAMP.test(timestamp!) || (session === undefined) !== (action === 'Expired')) continue;
    decisionsEnd = Math.min(decisionsEnd, i);
    finish(i);
    reply = action === 'Reply' ? { timestamp: timestamp!, harness: harness!, session: session! } : undefined;
    start = i + 1;
  }
  finish(lines.length);
  return { decisions: lines.slice(0, decisionsEnd).join('\n').trimEnd(), replies };
}

/** Match reply headings in body order to distinct lifecycle events. Pass even consumed replies. */
export function loggedReplies<R extends RequestReply>(
  lines: readonly LogLine[], requestId: string, replies: readonly R[],
): { reply: R; stale: boolean }[] {
  const key = (ts: string, harness: string, session: string) => JSON.stringify([ts, harness, session]);
  const updates = new Map<string, { positions: number[]; used: number }>();
  let lastRevision = -1;
  for (const [i, line] of lines.entries()) {
    if (line.id !== requestId || line.kind !== 'request') continue;
    if (line.event === 'revised') lastRevision = i;
    if (line.event !== 'updated' || !line.harness) continue;
    const attribution = key(line.ts, line.harness, line.session ?? 'unknown');
    const matches = updates.get(attribution) ?? { positions: [], used: 0 };
    matches.positions.push(i);
    updates.set(attribution, matches);
  }
  const matched: { reply: R; stale: boolean }[] = [];
  for (const reply of replies) {
    const matches = updates.get(key(reply.timestamp, reply.harness, reply.session));
    const position = matches?.positions[matches.used++];
    if (position !== undefined) matched.push({ reply, stale: position < lastRevision });
  }
  return matched;
}
