import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { addProject } from '../src/projects.js';
import { scopeDir, writeEntry } from '../src/store.js';
import { readUsage } from '../src/usage.js';
import { CLI, makeRepo, requireBuild, sampleEntry, tempDir } from './helpers.js';

beforeAll(requireBuild);

function spawnLb(home: string, cwd: string, args: string[], input?: string) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd, env: { ...process.env, LEEBOARD_HOME: home }, encoding: 'utf8', input,
  });
}

function markerChild(path: string): string[] {
  return [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(path)}, 'ran')`];
}

describe('guard', () => {
  it('inherits stdio, preserves child argv and cwd, and relays the child exit code', () => {
    const home = tempDir();
    const cwd = tempDir();
    const checked = tempDir();
    const childArgs = ['--help', '--cwd', '$HOME; not a command', '--', '-v', ''];
    const r = spawnLb(home, cwd, [
      'guard', 'push', '--cwd', relative(cwd, checked), '--', process.execPath, '-e',
      `console.log(JSON.stringify([process.cwd(), require('node:fs').readFileSync(0, 'utf8'), ...process.argv.slice(1)]));
       console.error('child stderr'); process.exitCode = 7;`,
      '--', ...childArgs,
    ], 'child stdin\n');
    expect(r).toMatchObject({ status: 7, stdout: JSON.stringify([cwd, 'child stdin\n', ...childArgs]) + '\n', stderr: 'child stderr\n' });
    expect(readUsage(home)).toEqual([expect.objectContaining({
      cwd: checked, command: 'check', tag: 'push', guard: true, blocked: false, harness: null, session: null,
    })]);
  });

  it('blocks in the selected project and emits plain check output to stderr after the header', () => {
    const home = tempDir();
    const cwd = tempDir();
    const repo = makeRepo();
    addProject(home, { name: 'alpha', paths: [repo] });
    const hold = sampleEntry({
      id: 'hold-no-push-0001', kind: 'hold', scope: 'project:alpha',
      title: 'Freeze pushes', release: 'owner says go', blocks: ['push'],
    });
    writeEntry(home, hold);
    const checked = spawnLb(home, repo, ['check', '--blocks', 'push']);
    expect(checked).toMatchObject({ status: 3, stdout: expect.stringContaining(hold.id), stderr: '' });
    const marker = join(cwd, 'ran');
    const child = markerChild(marker);
    const refused = spawnLb(home, cwd, ['guard', 'push', '--cwd', relative(cwd, repo), '--', ...child]);
    expect(refused).toMatchObject({
      status: 3, stdout: '', stderr: 'lb guard: push is blocked by an active hold\n' + checked.stdout,
    });
    expect(existsSync(marker)).toBe(false);
    expect(readUsage(home)).toEqual([
      expect.objectContaining({ command: 'check', blocked: true }),
      expect.objectContaining({
        command: 'check', tag: 'push', guard: true, blocked: true, project: 'alpha', cwd: repo, harness: null, session: null,
      }),
    ]);
    expect(spawnLb(home, cwd, ['guard', 'push', '--', ...child])).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(existsSync(marker)).toBe(true);
    expect(spawnLb(home, repo, ['guard', 'merge', '--', process.execPath, '-e', ''])).toMatchObject({ status: 0, stdout: '', stderr: '' });
  });

  it('fails closed if a hold file in scope cannot be read as an entry', () => {
    const home = tempDir();
    const cwd = tempDir();
    const dir = scopeDir(home, 'global');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hold-broken.md'), 'no frontmatter');
    const checked = spawnLb(home, cwd, ['check', '--blocks', 'merge']);
    expect(checked).toMatchObject({ status: 3, stdout: expect.stringContaining('hold-broken.md') });
    const marker = join(cwd, 'ran');
    expect(spawnLb(home, cwd, ['guard', 'merge', '--', ...markerChild(marker)])).toMatchObject({
      status: 3, stdout: '', stderr: 'lb guard: merge is blocked by an active hold\n' + checked.stdout,
    });
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects malformed invocations without spawning or recording a check', () => {
    const home = tempDir();
    const cwd = tempDir();
    const marker = join(cwd, 'ran');
    const child = markerChild(marker);
    for (const args of [
      ['guard', '--', ...child], ['guard', ' ', '--', ...child], ['guard', 'push', ...child],
      ['guard', 'push', '--'], ['guard', 'push', 'extra', '--', ...child], ['guard', 'push', '--', ''],
    ]) {
      expect(spawnLb(home, cwd, args)).toMatchObject({ status: 1, stdout: '', stderr: expect.stringMatching(/^lb: /) });
    }
    expect(existsSync(marker)).toBe(false);
    expect(readUsage(home)).toEqual([]);
  });

  it('returns 127 and an lb diagnostic when the command cannot be started', () => {
    const cwd = tempDir();
    expect(spawnLb(tempDir(), cwd, ['guard', 'push', '--', join(cwd, 'missing-command')])).toMatchObject({
      status: 127, stdout: '', stderr: expect.stringMatching(/^lb: [^\n]+\n$/),
    });
  });

  it.skipIf(process.platform === 'win32')('returns 128 plus the child signal number', () => {
    expect(spawnLb(tempDir(), tempDir(), [
      'guard', 'push', '--', process.execPath, '-e', "process.kill(process.pid, 'SIGTERM')",
    ])).toMatchObject({ status: 143, signal: null, stdout: '', stderr: '' });
  });
});
