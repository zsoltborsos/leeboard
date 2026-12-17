import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { usageError } from '../errors.js';
import { findRepo, git } from '../git.js';
import { ok, type RunResult } from '../result.js';

const MARKER = '# leeboard pre-push hook';
const PRE_PUSH_HOOK = `#!/bin/sh
${MARKER}
if ! command -v lb >/dev/null 2>&1; then
  printf '%s\\n' 'lb pre-push: lb not found on PATH; skipping push hold check' >&2
  exit 0
fi
toplevel=$(git rev-parse --show-toplevel 2>/dev/null) || {
  printf '%s\\n' 'lb pre-push: could not resolve the Git working tree' >&2
  exit 1
}
exec lb check --blocks push --cwd "$toplevel"
`;

function hookOwnership(path: string): 'missing' | 'owned' | 'foreign' {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return 'missing';
  return stat.isFile() && readFileSync(path, 'utf8').split('\n').includes(MARKER) ? 'owned' : 'foreign';
}

export function hooksCommand(cwd: string, args: string[]): RunResult {
  const action = args[0];
  if (args.length !== 1 || (action !== 'install' && action !== 'remove')) {
    throw usageError('usage: lb hooks install|remove [--cwd <dir>]');
  }
  const repo = findRepo(cwd);
  if (!repo) throw usageError('lb hooks requires a Git working tree');
  const dir = git(repo.toplevel, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  if (!dir) throw usageError('could not resolve the Git hooks directory');
  const path = join(dir, 'pre-push');
  const ownership = hookOwnership(path);

  if (action === 'remove') {
    if (ownership !== 'owned') throw usageError(`no Leeboard pre-push hook at ${path}`);
    unlinkSync(path);
    return ok();
  }

  if (ownership === 'foreign') {
    throw usageError(`pre-push hook at ${path} is not Leeboard's; add 'lb check --blocks push' to it and propagate its exit status`);
  }
  if (ownership === 'owned') {
    // Set the mode before publishing so Git never sees a non-executable replacement.
    const staging = mkdtempSync(join(dir, '.lb-pre-push-'));
    try {
      const replacement = join(staging, 'pre-push');
      writeFileSync(replacement, PRE_PUSH_HOOK);
      chmodSync(replacement, 0o755);
      renameSync(replacement, path);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } else {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, PRE_PUSH_HOOK, { flag: 'wx', mode: 0o755 });
    chmodSync(path, 0o755);
  }
  return ok();
}
