import { spawnSync } from 'node:child_process';
import { constants } from 'node:os';
import type { Ctx } from '../context.js';
import { EXIT } from '../errors.js';
import { result, type RunResult } from '../result.js';
import { appendUsage } from '../usage.js';
import { check, renderCheck } from './check.js';

export function guardCommand(
  ctx: Ctx, tag: string, executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  startedAt = performance.now(),
): RunResult {
  const { project, holds, unreadable, unreadableDirectories, blocked } = check(ctx, tag);
  const reason = unreadableDirectories.length > 0 ? 'because an entries directory could not be scanned' : 'by an active hold';
  const refusal = blocked ? {
    code: EXIT.CHECK_BLOCKED,
    stdout: '',
    stderr: `lb guard: ${tag} is blocked ${reason}\n${renderCheck(holds, unreadable, unreadableDirectories)}`,
  } : null;
  appendUsage(ctx, project, { command: 'check', tag, blocked, holds: holds.map(({ id }) => id), guard: true }, startedAt);
  if (refusal) return refusal;

  try {
    const child = spawnSync(executable, args, { cwd, env, stdio: 'inherit', shell: false });
    if (child.error) throw child.error;
    return result(child.status ?? 128 + constants.signals[child.signal!], '');
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ');
    return { code: 127, stdout: '', stderr: `lb: ${message}\n` };
  }
}
