import { displayStatus, type DisplayStatus, type Entry, isActive } from './entry.js';

export interface SuccessorResolution {
  successors: Entry[];
  /** No reachable live entry: lapsed, missing, closed or cyclic chains resolve to null. */
  current: Entry | null;
  /** Selected live/closed/lapsed endpoint or first failed branch's end; null if no entry or successor was found. */
  chainEnd: { id: string; status: DisplayStatus } | null;
}

/** Index reverse supersedes links once, in input order, without reading or changing the store. */
export function createSuccessorResolver(entries: readonly Entry[], now: Date): (id: string) => SuccessorResolution {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const successors = new Map<string, Entry[]>();
  for (const entry of entries) {
    for (const old of new Set(entry.supersedes ?? [])) {
      const direct = successors.get(old) ?? [];
      if (!direct.some((next) => next.id === entry.id)) direct.push(entry);
      successors.set(old, direct);
    }
  }

  const terminal = (id: string, seen: Set<string>): Entry | null => {
    const entry = byId.get(id);
    if (!entry) return null;
    // A repeated entry names the cycle; a superseded leaf names the missing successor.
    if (entry.status !== 'superseded' || seen.has(id)) return entry;
    seen.add(id);
    let firstEnd: Entry | null = null;
    for (const next of successors.get(id) ?? []) {
      const found = terminal(next.id, seen);
      if (found && isActive(found, now)) return found;
      firstEnd ??= found;
    }
    return firstEnd ?? entry;
  };
  return (id) => {
    const end = terminal(id, new Set());
    const direct = successors.get(id) ?? [];
    return {
      successors: direct,
      current: end && isActive(end, now) ? end : null,
      chainEnd: end && (end.status !== 'superseded' || direct.length > 0) ? { id: end.id, status: displayStatus(end, now) } : null,
    };
  };
}
