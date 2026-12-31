import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { check, checkCommand, renderCheck } from '../src/commands/check.js';
import { createEntry, releaseHold } from '../src/change.js';
import type { Ctx } from '../src/context.js';
import { EXIT, LeeboardError } from '../src/errors.js';
import { addProject } from '../src/projects.js';
import { scopeDir, writeEntry } from '../src/store.js';
import { readUsage } from '../src/usage.js';
import { lb, makeRepo, sampleEntry, tempDir } from './helpers.js';

function world(now = '2026-10-17T14:02:11Z') {
  const home = tempDir();
  const repo = makeRepo();
  addProject(home, { name: 'alpha', paths: [repo] });
  // Registration takes the store lock; start the test with no state directory.
  rmSync(join(home, 'state'), { recursive: true, force: true });
  const ctx: Ctx = { home, cwd: repo, now: new Date(now), identity: { harness: 'claude-code', session: 'A', origin: 'agent-inferred' } };
  return { home, repo, ctx };
}

describe('check', () => {
  it('finds nothing when no hold blocks the tag', () => {
    const { ctx } = world();
    createEntry(ctx, { kind: 'hold', title: 'Other', release: 'r', blocks: ['deploy'] });
    createEntry(ctx, { kind: 'rule', title: 'Not a hold' });
    expect(check(ctx, 'helmraiser-run').holds).toEqual([]);
    expect(renderCheck([])).toBe('');
  });

  it('reports every active hold in scope that blocks the tag', () => {
    const { ctx } = world();
    const project = createEntry(ctx, { kind: 'hold', title: 'Tunnel open', release: 'tunnel closed', blocks: ['helmraiser-run', 'deploy'] });
    const global = createEntry(ctx, { kind: 'hold', title: 'Freeze', release: 'the owner says so', blocks: ['helmraiser-run'], scope: 'global' });
    const machine = createEntry(ctx, { kind: 'hold', title: 'Laptop busy', release: 'build done', blocks: ['helmraiser-run'], scope: 'machine' });

    const blocking = check(ctx, 'helmraiser-run').holds;
    expect(blocking.map((hold) => hold.id).sort()).toEqual([project.id, global.id, machine.id].sort());
    expect(renderCheck(blocking)).toContain(`- [${project.id}] Tunnel open — release: tunnel closed — blocks: helmraiser-run, deploy\n`);
    expect(check(ctx, 'deploy').holds.map((hold) => hold.id)).toEqual([project.id]);
  });

  it('ignores released holds and holds whose until has passed', () => {
    const { ctx } = world('2026-11-03T12:00:00Z');
    const released = createEntry(ctx, { kind: 'hold', title: 'Released', release: 'r', blocks: ['t'] });
    createEntry({ ...ctx, now: new Date('2026-11-01T00:00:00Z') }, { kind: 'hold', title: 'Expired', release: 'r', blocks: ['t'], until: '2026-11-02' });
    const today = createEntry(ctx, { kind: 'hold', title: 'Ends today', release: 'r', blocks: ['t'], until: '2026-11-03' });
    releaseHold(ctx, released.id);

    expect(check(ctx, 't').holds.map((hold) => hold.id)).toEqual([today.id]);
  });

  it('only looks at scopes in play: another project is not consulted, and outside git only global and machine are', () => {
    const { ctx, home } = world();
    createEntry(ctx, { kind: 'hold', title: 'Beta only', release: 'r', blocks: ['t'], scope: 'project:beta' });
    const mine = createEntry(ctx, { kind: 'hold', title: 'Alpha', release: 'r', blocks: ['t'] });
    const global = createEntry(ctx, { kind: 'hold', title: 'Global', release: 'r', blocks: ['t'], scope: 'global' });

    expect(check(ctx, 't').holds.map((hold) => hold.id).sort()).toEqual([mine.id, global.id].sort());
    const machine = createEntry(ctx, { kind: 'hold', title: 'Machine', release: 'r', blocks: ['t'], scope: 'machine' });
    const outside = { ...ctx, home, cwd: tempDir('lb-plain-') };
    expect(check(outside, 't').holds.map((hold) => hold.id).sort(), 'check must keep machine holds outside projects')
      .toEqual([global.id, machine.id].sort());
  });

  it('reports the project it was asked in, and records nothing', () => {
    const { ctx, home } = world();
    expect(check(ctx, 'deploy')).toEqual({ project: 'alpha', holds: [], unreadable: [], unreadableDirectories: [], blocked: false });
    expect(existsSync(join(home, 'state'))).toBe(false);
  });

  it.each(['global', 'machine', 'project:alpha'])('fails closed for malformed hold filenames in %s', async (scope) => {
    const { ctx, home, repo } = world();
    mkdirSync(scopeDir(home, scope), { recursive: true });
    const path = join(scopeDir(home, scope), 'hold-broken.md');
    writeFileSync(path, 'no frontmatter');
    const result = check(ctx, 'any-tag');
    expect(result.unreadable).toEqual([{ path, scope, error: expect.stringMatching(/frontmatter/) }]);
    expect(existsSync(join(home, 'state'))).toBe(false);
    const cli = await lb(home, ['check', '--blocks', 'push'], { cwd: repo });
    expect(cli.code).toBe(3);
    expect(cli.err).toBe('');
    expect(cli.out).toContain(`${path} — could not be parsed:`);
    expect(cli.out).toContain('fix or remove this file');
    writeEntry(home, sampleEntry({ id: 'hold-broken', kind: 'hold', scope, blocks: ['push'] }));
    expect(check(ctx, 'push').unreadable).toEqual([]);
    expect(check(ctx, 'push').holds).toHaveLength(1);
    rmSync(path);
    expect(check(ctx, 'push').holds).toEqual([]);
  });

  it('ignores other-project hold failures and non-holds, including outside registered projects', async () => {
    const { ctx, home, repo } = world();
    for (const scope of ['project:beta', 'project:alpha', 'global']) {
      mkdirSync(scopeDir(home, scope), { recursive: true });
      writeFileSync(join(scopeDir(home, scope), scope === 'global' ? 'rule-broken.md' : 'hold-broken.md'), 'broken');
    }
    expect(check(ctx, 'push').unreadable.map((file) => file.scope)).toEqual(['project:alpha']);
    const outside = tempDir();
    expect(check({ ...ctx, cwd: outside }, 'push').unreadable).toEqual([]);
    rmSync(join(scopeDir(home, 'project:alpha'), 'hold-broken.md'));
    expect(await lb(home, ['check', '--blocks', 'push'], { cwd: repo })).toEqual({ code: 0, out: '', err: '' });
  });

  it('renders ordinary holds alongside single-line unreadable diagnostics', () => {
    const { ctx, home } = world();
    const hold = createEntry(ctx, { kind: 'hold', title: 'Freeze', release: 'told', blocks: ['push'] });
    const path = join(scopeDir(home, 'project:alpha'), 'hold-broken.md');
    writeFileSync(path, '---\ntitle: [\n---\n');
    const result = check(ctx, 'push');
    expect(result.unreadable[0]!.error).toContain('\n');
    const text = renderCheck(result.holds, result.unreadable);
    expect(text).toContain(`[${hold.id}] Freeze`);
    expect(text.trim().split('\n')).toHaveLength(2);
  });

  it('keeps JSON an array, appending hold-shaped unreadable files after real holds', async () => {
    const { ctx, home, repo } = world();
    const run = () => lb(home, ['check', '--blocks', 'push', '--json'], { cwd: repo });
    const clear = await run();
    expect(clear.code).toBe(0);
    expect(JSON.parse(clear.out)).toEqual([]);
    const hold = createEntry(ctx, { kind: 'hold', title: 'Freeze', release: 'told', blocks: ['push'] });
    const ordinary = await run();
    expect(ordinary.code).toBe(3);
    expect(JSON.parse(ordinary.out)).toEqual([expect.objectContaining({ id: hold.id, title: 'Freeze', release: 'told' })]);
    const paths = ['hold-broken.md', 'hold-yaml.md'].map((file) => join(scopeDir(home, 'project:alpha'), file));
    writeFileSync(paths[0]!, 'no frontmatter');
    writeFileSync(paths[1]!, '---\ntitle: [\n---\n');
    const blocked = await run();
    expect(blocked.code).toBe(3);
    expect(blocked.err).toBe('');
    const items = JSON.parse(blocked.out);
    expect(Array.isArray(items)).toBe(true);
    expect(items).toEqual([
      JSON.parse(ordinary.out)[0],
      { id: 'hold-broken', kind: 'hold', title: `Unreadable hold file: ${paths[0]} — could not be parsed: entry has no frontmatter`, release: 'fix or remove this file', unreadable: true },
      { id: 'hold-yaml', kind: 'hold', title: expect.stringContaining(`Unreadable hold file: ${paths[1]} — could not be parsed: `), release: 'fix or remove this file', unreadable: true },
    ]);
    expect(items[2].title).not.toMatch(/[\r\n\t]| {2}/);
    expect(items[0]).not.toHaveProperty('unreadable');
  });

  it('needs a tag', () => {
    const { ctx } = world();
    try {
      check(ctx, ' ');
      throw new Error('expected a rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(LeeboardError);
      expect((error as LeeboardError).exitCode).toBe(EXIT.USAGE);
    }
  });
});

describe('check command output', () => {
  it.each(['global', 'machine', 'project:alpha'])('blocks when the entries directory in %s cannot be scanned', async (scope) => {
    const { home, repo } = world();
    const path = scopeDir(home, scope);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'not a directory');
    const run = (...flags: string[]) => lb(home, ['check', '--blocks', 'push', ...flags], { cwd: repo });

    const plain = await run();
    expect(plain).toMatchObject({ code: 3, err: '' });
    expect(plain.out).toContain(`- ${path} — could not scan entries directory: `);
    expect(plain.out).toMatch(/ENOTDIR|not a directory/i);
    const json = await run('--json');
    expect(json).toMatchObject({ code: 3, err: '' });
    expect(JSON.parse(json.out)).toEqual([
      { kind: 'unreadable-directory', path, scope, error: expect.stringMatching(/ENOTDIR|not a directory/i) },
    ]);
    expect(readUsage(home)).toEqual([
      expect.objectContaining({ command: 'check', tag: 'push', blocked: true, holds: [] }),
      expect.objectContaining({ command: 'check', tag: 'push', blocked: true, holds: [] }),
    ]);
    expect(await lb(home, ['list', '--scope', scope, '--json'], { cwd: repo }))
      .toEqual({ code: 0, out: '[]\n', err: '' });

    rmSync(path);
    const other = scopeDir(home, 'project:beta');
    mkdirSync(dirname(other), { recursive: true });
    writeFileSync(other, 'out of scope');
    expect(await run()).toEqual({ code: 0, out: '', err: '' });
    expect(await run('--json')).toEqual({ code: 0, out: '[]\n', err: '' });
  });

  it.each([false, true])('returns exact clear output (json=%s)', (json) => {
    const { ctx } = world();
    expect(checkCommand(ctx, { tag: 'push', json }))
      .toEqual({ code: 0, stdout: json ? '[]\n' : '', stderr: '' });
  });

  it.each([false, true])('returns exact blocked output (json=%s)', (json) => {
    const { ctx } = world();
    const hold = createEntry(ctx, { kind: 'hold', title: 'Freeze', release: 'told', blocks: ['push'] });
    const expected = [{
      id: hold.id, kind: 'hold', scope: 'project:alpha', status: 'active', title: 'Freeze',
      author: ctx.identity, created: hold.created, updated: hold.updated, release: 'told', blocks: ['push'],
    }];
    expect(checkCommand(ctx, { tag: 'push', json }))
      .toEqual({ code: 3, stdout: json ? JSON.stringify(expected) + '\n' : `- [${hold.id}] Freeze — release: told — blocks: push\n`, stderr: '' });
  });

  it.each([false, true])('returns exact unreadable-only output (json=%s)', (json) => {
    const { ctx, home } = world();
    const dir = scopeDir(home, 'project:alpha');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'hold-broken.md');
    writeFileSync(path, 'no frontmatter');
    const expected = [{
      id: 'hold-broken', kind: 'hold',
      title: `Unreadable hold file: ${path} — could not be parsed: entry has no frontmatter`,
      release: 'fix or remove this file', unreadable: true,
    }];
    expect(checkCommand(ctx, { tag: 'push', json }))
      .toEqual({ code: 3, stdout: json ? JSON.stringify(expected) + '\n' : `- ${path} — could not be parsed: entry has no frontmatter — fix or remove this file\n`, stderr: '' });
  });

  it.each([false, true])('appends file and directory diagnostics in order after holds (json=%s)', (json) => {
    const { ctx, home } = world();
    const hold = createEntry(ctx, { kind: 'hold', title: 'Freeze', release: 'told', blocks: ['push'] });
    const dir = scopeDir(home, 'project:alpha');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'hold-broken.md');
    writeFileSync(path, 'no frontmatter');
    const expected = [
      {
        id: hold.id, kind: 'hold', scope: 'project:alpha', status: 'active', title: 'Freeze',
        author: ctx.identity, created: hold.created, updated: hold.updated, release: 'told', blocks: ['push'],
      },
      {
        id: 'hold-broken', kind: 'hold',
        title: `Unreadable hold file: ${path} — could not be parsed: entry has no frontmatter`,
        release: 'fix or remove this file', unreadable: true,
      },
    ];
    const text = `- [${hold.id}] Freeze — release: told — blocks: push\n` +
      `- ${path} — could not be parsed: entry has no frontmatter — fix or remove this file\n`;
    expect(checkCommand(ctx, { tag: 'push', json }))
      .toEqual({ code: 3, stdout: json ? JSON.stringify(expected) + '\n' : text, stderr: '' });

    const broken = scopeDir(home, 'global');
    mkdirSync(dirname(broken), { recursive: true });
    writeFileSync(broken, 'not a directory');
    const mixed = checkCommand(ctx, { tag: 'push', json });
    expect(mixed).toMatchObject({ code: 3, stderr: '' });
    if (json) {
      expect(JSON.parse(mixed.stdout)).toEqual([
        ...expected,
        { kind: 'unreadable-directory', path: broken, scope: 'global', error: expect.stringMatching(/ENOTDIR|not a directory/i) },
      ]);
    } else {
      const prefix = `${text}- ${broken} — could not scan entries directory: `;
      expect(mixed.stdout.startsWith(prefix)).toBe(true);
      expect(mixed.stdout.slice(prefix.length)).toMatch(/^[^\n]*(?:ENOTDIR|not a directory)[^\n]*\n$/i);
    }
  });
});
