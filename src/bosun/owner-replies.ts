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

/** Corroborate a heading against the existing body-free lifecycle log. */
export function replyWasLogged(lines: readonly LogLine[], requestId: string, reply: RequestReply): boolean {
  return lines.some((line) => line.event === 'updated' && line.id === requestId && line.kind === 'request'
    && line.ts === reply.timestamp && line.harness === reply.harness && (line.session ?? 'unknown') === reply.session);
}
