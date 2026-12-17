import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { addProject } from '../src/projects.js';
import { writeEntry } from '../src/store.js';
import { CLI, fakeRunnerBin, git, makeRepo, requireBuild, sampleEntry, tempDir } from './helpers.js';

beforeAll(requireBuild);

function spawnLb(home: string, cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [CLI, 'hooks', ...args], {
    env: { ...process.env, LEEBOARD_HOME: home }, cwd, encoding: 'utf8',
  });
}

const marker = '# leeboard pre-push hook';
const defaultHook = (repo: string) => join(repo, '.git', 'hooks', 'pre-push');

function runPrePush(home: string, repo: string, bin: string) {
  // Let Git discover and invoke the effective hook, without transferring any refs.
  return spawnSync('git', ['hook', 'run', 'pre-push', '--', 'origin', './remote.git'], {
    env: { ...process.env, LEEBOARD_HOME: home, PATH: `${bin}:${process.env.PATH}` },
    cwd: repo, encoding: 'utf8', input: '',
  });
}

describe('hooks', () => {
  it('installs the default pre-push hook, which refuses a hold and clears after release', () => {
    const home = tempDir();
    const repo = makeRepo();
    expect(spawnLb(home, repo, 'install')).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(readFileSync(defaultHook(repo), 'utf8')).toMatch(/^#!\/bin\/sh\n# leeboard pre-push hook\n/);
    const bin = fakeRunnerBin();
    const hold = sampleEntry({
      id: 'hold-no-push-0001', kind: 'hold', title: 'Freeze pushes', release: 'owner says go', blocks: ['push'],
    });
    writeEntry(home, hold);
    const blocked = runPrePush(home, repo, bin);
    expect(blocked.status).toBe(3);
    expect(blocked.stdout + blocked.stderr).toContain(`[${hold.id}] Freeze pushes — release: owner says go`);
    writeEntry(home, { ...hold, status: 'released' });
    expect(runPrePush(home, repo, bin)).toMatchObject({ status: 0, stdout: '', stderr: '' });
  });

  it('resolves a relative core.hooksPath from the top level and quotes the project path', () => {
    const home = tempDir();
    const repo = tempDir("lb repo's $HOME-");
    const nested = join(repo, 'sub');
    const cwd = tempDir();
    git(repo, 'init', '-q');
    git(repo, 'config', 'core.hooksPath', 'custom/hooks');
    mkdirSync(nested);
    expect(spawnLb(home, cwd, 'install', '--cwd', relative(cwd, nested))).toMatchObject({ status: 0, stderr: '' });
    expect(existsSync(defaultHook(repo))).toBe(false);
    const hook = join(repo, 'custom', 'hooks', 'pre-push');
    expect(existsSync(hook)).toBe(true);
    addProject(home, { name: 'alpha', paths: [repo] });
    writeEntry(home, sampleEntry({
      id: 'hold-project-push-0001', kind: 'hold', scope: 'project:alpha',
      title: 'Project push hold', release: 'owner says go', blocks: ['push'],
    }));
    const checked = runPrePush(home, repo, fakeRunnerBin());
    expect(checked.status).toBe(3);
    expect(checked.stdout + checked.stderr).toContain('Project push hold');
    expect(spawnLb(home, nested, 'remove')).toMatchObject({ status: 0, stderr: '' });
    expect(existsSync(hook)).toBe(false);
  });

  it('still blocks project pushes after the installing linked worktree is removed', () => {
    const home = tempDir();
    const repo = makeRepo();
    const worktree = tempDir('lb-linked-');
    git(repo, 'worktree', 'add', '-q', '--detach', worktree);
    expect(spawnLb(home, worktree, 'install')).toMatchObject({ status: 0, stderr: '' });
    expect(existsSync(defaultHook(repo))).toBe(true);
    git(repo, 'worktree', 'remove', worktree);
    expect(existsSync(worktree)).toBe(false);

    addProject(home, { name: 'alpha', paths: [repo] });
    writeEntry(home, sampleEntry({
      id: 'hold-linked-push-0001', kind: 'hold', scope: 'project:alpha',
      title: 'Linked worktree push hold', release: 'owner says go', blocks: ['push'],
    }));
    const checked = runPrePush(home, repo, fakeRunnerBin());
    expect(checked.status).toBe(3);
    expect(checked.stdout + checked.stderr).toContain('Linked worktree push hold');
  });

  it('checks the pushing repository when multiple repositories use the same absolute hooks path', () => {
    const home = tempDir();
    const held = makeRepo();
    const clear = makeRepo();
    const hooks = tempDir('lb-shared-hooks-');
    for (const repo of [held, clear]) {
      git(repo, 'config', 'core.hooksPath', hooks);
      expect(spawnLb(home, repo, 'install')).toMatchObject({ status: 0, stderr: '' });
    }
    addProject(home, { name: 'alpha', paths: [held] });
    writeEntry(home, sampleEntry({
      id: 'hold-shared-hook-0001', kind: 'hold', scope: 'project:alpha',
      title: 'Shared hook project hold', release: 'owner says go', blocks: ['push'],
    }));
    const bin = fakeRunnerBin();
    const checked = runPrePush(home, held, bin);
    expect(checked.status).toBe(3);
    expect(checked.stdout + checked.stderr).toContain('Shared hook project hold');
    expect(runPrePush(home, clear, bin)).toMatchObject({ status: 0, stdout: '', stderr: '' });
  });

  it('refuses to run a hold check when the hook cannot resolve the repository', () => {
    const repo = makeRepo();
    const home = tempDir();
    expect(spawnLb(home, repo, 'install')).toMatchObject({ status: 0 });
    expect(spawnSync(defaultHook(repo), [], {
      cwd: tempDir(), env: { ...process.env, LEEBOARD_HOME: home, PATH: `${fakeRunnerBin()}:${process.env.PATH}` },
      encoding: 'utf8',
    })).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('could not resolve the Git working tree') });
    expect(existsSync(join(home, 'state', 'usage.jsonl'))).toBe(false);
  });

  it('makes its replacement hook executable before publishing it on reinstall', () => {
    const home = tempDir();
    const repo = makeRepo();
    const hook = defaultHook(repo);
    expect(spawnLb(home, repo, 'install')).toMatchObject({ status: 0 });
    const original = readFileSync(hook, 'utf8');
    writeFileSync(hook, `#!/bin/sh\n${marker}\nexit 42\n`);
    chmodSync(hook, 0o600);
    // Sample the replacement mode at the rename, before any post-rename chmod can run.
    const script = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { pathToFileURL } from 'node:url';
      process.umask(0o077);
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === ${JSON.stringify(hook)}) console.log((fs.statSync(from).mode & 0o777).toString(8));
        rename(from, to);
      };
      syncBuiltinESMExports();
      await import(pathToFileURL(process.argv[1]));
    `;
    expect(spawnSync(process.execPath, ['--input-type=module', '-e', script, CLI, 'hooks', 'install'], {
      cwd: repo, env: { ...process.env, LEEBOARD_HOME: home }, encoding: 'utf8',
    })).toMatchObject({ status: 0, stdout: '755\n', stderr: '' });
    expect(readFileSync(hook, 'utf8')).toBe(original);
    expect(statSync(hook).mode & 0o777).toBe(0o755);
    expect(spawnLb(home, repo, 'remove')).toMatchObject({ status: 0, stderr: '' });
    expect(existsSync(hook)).toBe(false);
    expect(spawnLb(home, repo, 'remove')).toMatchObject({ status: 1, stderr: expect.stringContaining('pre-push') });
  });

  it('never changes a foreign hook, even if it mentions the marker', () => {
    const home = tempDir();
    const repo = makeRepo();
    const hook = defaultHook(repo);
    const foreign = `#!/bin/sh\nprintf '%s\\n' '${marker}'\n`;
    writeFileSync(hook, foreign);
    expect(spawnLb(home, repo, 'install')).toMatchObject({
      status: 1, stderr: expect.stringContaining('lb check --blocks push'),
    });
    expect(readFileSync(hook, 'utf8')).toBe(foreign);
    expect(spawnLb(home, repo, 'remove')).toMatchObject({ status: 1, stderr: expect.stringContaining('pre-push') });
    expect(readFileSync(hook, 'utf8')).toBe(foreign);
  });

  it('treats a symlink to a marked file as foreign', () => {
    const home = tempDir();
    const repo = makeRepo();
    const hook = defaultHook(repo);
    const target = join(repo, 'target');
    const text = `#!/bin/sh\n${marker}\nexit 42\n`;
    writeFileSync(target, text);
    symlinkSync(target, hook);
    expect(spawnLb(home, repo, 'install')).toMatchObject({ status: 1 });
    expect(spawnLb(home, repo, 'remove')).toMatchObject({ status: 1 });
    expect(readlinkSync(hook)).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe(text);
  });

  it('rejects invalid actions and requires a Git working tree', () => {
    const home = tempDir();
    const cwd = tempDir();
    for (const args of [[], ['other'], ['install', 'extra']]) {
      expect(spawnLb(home, cwd, ...args)).toMatchObject({ status: 1, stderr: expect.stringContaining('usage: lb hooks') });
    }
    for (const action of ['install', 'remove']) {
      expect(spawnLb(home, cwd, action)).toMatchObject({ status: 1, stderr: expect.stringContaining('Git working tree') });
    }
  });

  it('warns once and allows the push when lb is missing from PATH', () => {
    const repo = makeRepo();
    expect(spawnLb(tempDir(), repo, 'install')).toMatchObject({ status: 0 });
    expect(spawnSync(defaultHook(repo), [], {
      cwd: repo, env: { ...process.env, PATH: tempDir() }, encoding: 'utf8',
    })).toMatchObject({
      status: 0, stdout: '', stderr: 'lb pre-push: lb not found on PATH; skipping push hold check\n',
    });
  });
});
