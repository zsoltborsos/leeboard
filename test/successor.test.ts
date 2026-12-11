import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { writeEntry } from '../src/store.js';
import * as store from '../src/store.js';
import { annotateSuccessors, createSuccessorResolver, successorArrow, withoutCurrent } from '../src/successor.js';
import { sampleEntry, tempDir } from './helpers.js';

describe('successor resolver', () => {
  const now = new Date('2026-10-17T12:00:00Z');
  const a = sampleEntry({ id: 'rule-a', status: 'superseded' });
  const b = sampleEntry({ id: 'rule-b', status: 'superseded', supersedes: [a.id] });
  const c = sampleEntry({ id: 'rule-c', supersedes: [b.id] });

  it('resolves live entries to themselves and reports standalone lapsed entries without a current', () => {
    const active = sampleEntry();
    expect(createSuccessorResolver([active], now)(active.id)).toEqual({ successors: [], current: active, chainEnd: { id: active.id, status: 'active' } });
    const lapsed = { ...active, until: '2000-01-01' };
    expect(createSuccessorResolver([lapsed], now)(lapsed.id)).toEqual({ successors: [], current: null, chainEnd: { id: lapsed.id, status: 'lapsed' } });
  });

  it('reports lapsed direct and multihop endpoints without changing stored status', () => {
    const lapsed = { ...c, until: '2000-01-01' };
    const entries = [a, b, lapsed];
    const before = structuredClone(entries);
    const resolve = createSuccessorResolver(entries, now);
    expect(resolve(a.id)).toEqual({ successors: [b], current: null, chainEnd: { id: c.id, status: 'lapsed' } });
    expect(resolve(b.id)).toEqual({ successors: [lapsed], current: null, chainEnd: { id: c.id, status: 'lapsed' } });
    expect(entries).toEqual(before);
    expect(lapsed.status).toBe('active');
  });

  it('skips a lapsed branch for a live branch, otherwise preserves the first failed endpoint', () => {
    const lapsed = { ...c, until: '2000-01-01' };
    const live = sampleEntry({ id: 'rule-live', supersedes: [a.id] });
    expect(createSuccessorResolver([a, b, lapsed, live], now)(a.id)).toEqual({
      successors: [b, live], current: live, chainEnd: { id: live.id, status: 'active' },
    });
    const closed = { ...live, status: 'revoked' as const };
    expect(createSuccessorResolver([a, b, lapsed, closed], now)(a.id)).toEqual({
      successors: [b, closed], current: null, chainEnd: { id: c.id, status: 'lapsed' },
    });
  });

  it('follows one hop and multiple hops without mutating fixtures or sharing visited state', () => {
    const entries = [a, b, c];
    const before = structuredClone(entries);
    const resolve = createSuccessorResolver(entries, now);
    expect(resolve(a.id)).toEqual({ successors: [b], current: c, chainEnd: { id: c.id, status: 'active' } });
    expect(resolve(b.id)).toEqual({ successors: [c], current: c, chainEnd: { id: c.id, status: 'active' } });
    expect(resolve(a.id).current).toBe(c);
    expect(entries).toEqual(before);
  });

  it('resolves several old entries merged into one replacement, deduplicating direct links', () => {
    const old = sampleEntry({ id: 'rule-other', status: 'superseded' });
    const merged = sampleEntry({ supersedes: [a.id, old.id, a.id] });
    const resolve = createSuccessorResolver([a, old, merged], now);
    expect(resolve(a.id)).toEqual({ successors: [merged], current: merged, chainEnd: { id: merged.id, status: 'active' } });
    expect(resolve(old.id).current).toBe(merged);
  });

  it('returns all direct successors in input order and selects the first reachable active branch', () => {
    const first = sampleEntry({ id: 'rule-first', supersedes: [a.id] });
    const second = sampleEntry({ id: 'rule-second', supersedes: [a.id] });
    expect(createSuccessorResolver([a, second, first], now)(a.id)).toEqual({ successors: [second, first], current: second, chainEnd: { id: second.id, status: 'active' } });
    const revoked = { ...first, status: 'revoked' as const };
    expect(createSuccessorResolver([a, revoked, second], now)(a.id)).toEqual({ successors: [revoked, second], current: second, chainEnd: { id: second.id, status: 'active' } });
  });

  it.each(['revoked', 'released', 'done', 'retired', 'expired'] as const)('does not follow a %s endpoint', (status) => {
    const closed = { ...b, status };
    const resolve = createSuccessorResolver([a, closed, c], now);
    expect(resolve(a.id)).toEqual({ successors: [closed], current: null, chainEnd: { id: closed.id, status } });
    expect(resolve(closed.id)).toMatchObject({ current: null, chainEnd: { id: closed.id, status } });
  });

  it('leaves unknown ids and superseded entries without a replacement unresolved', () => {
    const resolve = createSuccessorResolver([a, c], now);
    expect(resolve(a.id)).toEqual({ successors: [], current: null, chainEnd: null });
    expect(resolve('unknown')).toEqual({ successors: [], current: null, chainEnd: null });
    // The missing starting entry must exist before its meaning can be followed.
    expect(resolve(b.id)).toEqual({ successors: [c], current: null, chainEnd: null });
  });

  it('reports a superseded leaf or closed endpoint through several hops', () => {
    expect(createSuccessorResolver([a, b], now)(a.id)).toEqual({
      successors: [b], current: null, chainEnd: { id: b.id, status: 'superseded' },
    });
    const revoked = { ...c, status: 'revoked' as const };
    expect(createSuccessorResolver([a, b, revoked], now)(a.id)).toEqual({
      successors: [b], current: null, chainEnd: { id: c.id, status: 'revoked' },
    });
  });

  it('reports the first failed branch endpoint if no branch reaches an active entry', () => {
    const revoked = { ...c, status: 'revoked' as const };
    const other = sampleEntry({ id: 'rule-other', status: 'released', supersedes: [a.id] });
    expect(createSuccessorResolver([a, b, revoked, other], now)(a.id).chainEnd).toEqual({ id: c.id, status: 'revoked' });
    expect(createSuccessorResolver([a, other, b, revoked], now)(a.id).chainEnd).toEqual({ id: other.id, status: 'released' });
  });

  it('terminates self-cycles, two-entry cycles and still tries later branches', () => {
    const self = { ...a, supersedes: [a.id] };
    expect(createSuccessorResolver([self], now)(a.id)).toEqual({ successors: [self], current: null, chainEnd: { id: a.id, status: 'superseded' } });
    const cyclicA = { ...a, supersedes: [b.id] };
    const resolve = createSuccessorResolver([cyclicA, b], now);
    expect(resolve(a.id)).toMatchObject({ current: null, chainEnd: { id: a.id, status: 'superseded' } });
    expect(resolve(b.id)).toMatchObject({ current: null, chainEnd: { id: b.id, status: 'superseded' } });
    const valid = { ...c, supersedes: [a.id] };
    expect(createSuccessorResolver([cyclicA, b, valid], now)(a.id)).toEqual({ successors: [b, valid], current: valid, chainEnd: { id: valid.id, status: 'active' } });
  });
});

describe('annotateSuccessors', () => {
  const now = new Date('2026-10-17T12:00:00Z');
  const a = sampleEntry({ id: 'rule-a-0001', status: 'superseded' });
  const b = sampleEntry({ id: 'rule-b-0002', status: 'superseded', supersedes: [a.id] });

  it('does not list entries or set successor fields for ordinary items in a missing store', () => {
    const home = join(tempDir(), 'missing');
    const items = [{ id: 'rule-live-0001', status: 'active' }, { id: 'rule-done-0002', status: 'done' }] as const;
    const before = structuredClone(items);
    const scan = vi.spyOn(store, 'listEntries');
    try {
      expect(() => annotateSuccessors(home, now, items)).not.toThrow();
      expect(scan).not.toHaveBeenCalled();
      expect(items).toStrictEqual(before);
    } finally { scan.mockRestore(); }
  });

  it.each([
    ['live', '2026-10-18', 'rule-c-0003'],
    ['lapsed', '2026-10-16', null],
  ])('lists the store once for a chain with a %s endpoint', (_state, until, current) => {
    const home = tempDir();
    const c = sampleEntry({ id: 'rule-c-0003', supersedes: [b.id], until });
    for (const entry of [a, b, c]) writeEntry(home, entry);
    const items = [a, b, c].map(({ id, status }) => ({ id, status }));
    const scan = vi.spyOn(store, 'listEntries');
    try {
      annotateSuccessors(home, now, items);
      expect(scan).toHaveBeenCalledExactlyOnceWith(home);
      expect(items).toStrictEqual([
        { id: a.id, status: 'superseded', supersededBy: [b.id], current },
        { id: b.id, status: 'superseded', supersededBy: [c.id], current },
        { id: c.id, status: 'active' },
      ]);
    } finally { scan.mockRestore(); }
  });

  it('reuses one index when annotating multiple superseded items', () => {
    const home = tempDir();
    const c = sampleEntry({ id: 'rule-c-0003', supersedes: [b.id] });
    const readLinks = vi.fn(() => []);
    // Resolving either item never visits this entry; only indexing reads its links.
    const unrelated = {
      ...sampleEntry({ id: 'rule-unrelated-0004' }),
      get supersedes() { return readLinks(); },
    };
    const scan = vi.spyOn(store, 'listEntries').mockReturnValue([a, b, c, unrelated]);
    const items = [a, b].map(({ id, status }) => ({ id, status }));
    try {
      annotateSuccessors(home, now, items);
      expect(scan).toHaveBeenCalledExactlyOnceWith(home);
      expect(readLinks).toHaveBeenCalledTimes(1);
      expect(items).toMatchObject([{ current: c.id }, { current: c.id }]);
    } finally { scan.mockRestore(); }
  });

  it('preserves scan order when choosing between live successors', () => {
    const first = sampleEntry({ id: 'rule-first-0001', supersedes: [a.id] });
    const second = sampleEntry({ id: 'rule-second-0002', supersedes: [a.id] });
    const items = [{ id: a.id, status: a.status }];
    const scan = vi.spyOn(store, 'listEntries').mockReturnValue([a, second, first]);
    try {
      annotateSuccessors(tempDir(), now, items);
      expect(items).toStrictEqual([
        { id: a.id, status: 'superseded', supersededBy: [second.id, first.id], current: second.id },
      ]);
    } finally { scan.mockRestore(); }
  });

  it('annotates direct successors in a cycle without naming a current entry', () => {
    const home = tempDir();
    writeEntry(home, { ...a, supersedes: [b.id] });
    writeEntry(home, b);
    const items = [a, b].map(({ id, status }) => ({ id, status }));
    annotateSuccessors(home, now, items);
    expect(items).toStrictEqual([
      { id: a.id, status: 'superseded', supersededBy: [b.id], current: null },
      { id: b.id, status: 'superseded', supersededBy: [a.id], current: null },
    ]);
  });
});

describe('successorArrow', () => {
  const superseded = { status: 'superseded' as const, supersededBy: ['first', 'second'] };

  it('prefers the current entry, then falls back to the first direct successor', () => {
    expect(successorArrow({ ...superseded, current: 'current' })).toBe('current');
    expect(successorArrow({ ...superseded, current: null })).toBe('first');
    expect(successorArrow(superseded)).toBe('first');
  });

  it('returns no target for missing successors or non-superseded items', () => {
    expect(successorArrow({ status: 'superseded', supersededBy: [], current: null })).toBeUndefined();
    expect(successorArrow({ ...superseded, status: 'active', current: 'current' })).toBeUndefined();
  });
});

it('withoutCurrent omits only the rendering field without mutating the input', () => {
  const item = { id: 'old', supersededBy: ['next'], current: 'current' };
  expect(withoutCurrent(item)).toStrictEqual({ id: 'old', supersededBy: ['next'] });
  expect(item.current).toBe('current');
});
