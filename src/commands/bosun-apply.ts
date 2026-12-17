import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPLY_PROMPT_TEMPLATE, parseApplyReport, renderApplyPrompt } from '../bosun/apply-prompt.js';
import { type ApplyDelivery, finishApplyReplies, type PendingOwnerReplies } from '../bosun/owner-decisions.js';
import { replyWasLogged } from '../bosun/owner-replies.js';
import { buildInvocation, parseStream, runAgent, validateRunnerOptions } from '../bosun/runner.js';
import { timestamp } from '../entry.js';
import { usageError } from '../errors.js';
import { readLogSince } from '../log.js';
import { jsonLine, type RunResult } from '../result.js';
import { listEntries } from '../store.js';
import type { FullContext, FullFlags, RunRecord } from './bosun-full.js';
import { noNewReply } from './bosun.js';

type ApplyFlags = Pick<FullFlags, 'runner' | 'model' | 'thinking' | 'timeout' | 'json'>;
type ApplyRecord = Omit<RunRecord, 'mirror'> & ApplyDelivery & { dir: string; reportPath: string | null };

export async function bosunApplyCommand(
  { home, cwd, env }: FullContext, flags: ApplyFlags, candidate: PendingOwnerReplies,
): Promise<RunResult> {
  const requestId = candidate.request.id;
  const { lines } = readLogSince(home, 0);
  const replies = candidate.replies.filter((reply) => replyWasLogged(lines, requestId, reply));
  if (replies.length === 0) return noNewReply(flags.json);

  const { runner, model } = validateRunnerOptions(flags.runner ?? '', flags.model ?? '', flags.thinking, 'apply-replies');
  const timeout = flags.timeout === undefined ? 30 : Number(flags.timeout);
  if (!(Number.isFinite(timeout) && timeout > 0)) throw usageError('--timeout must be a positive number of minutes');

  const batch = { ...candidate, replies };
  const startedAt = timestamp(new Date());
  const runId = `apply-${startedAt.replace(/[-:]/g, '')}-${randomBytes(4).toString('hex')}`;
  const dir = join(home, 'state', 'bosun', runId);
  const promptFile = join(dir, 'prompt.md');
  const { prompt, questionCount } = renderApplyPrompt(readFileSync(APPLY_PROMPT_TEMPLATE, 'utf8'), batch, listEntries(home));
  const invocation = buildInvocation({
    runner, model, thinking: flags.thinking, home, session: runId, env,
    prompt, promptFile, kickoff: 'Apply the new Bosun owner replies now.',
  });

  mkdirSync(dir);
  writeFileSync(promptFile, prompt);
  const transcript = join(dir, 'transcript.jsonl');
  const { wallMs, ...exit } = await runAgent(invocation, {
    transcript, stderr: join(dir, 'stderr.log'), timeoutMs: Math.round(timeout * 60_000),
  });
  const facts = parseStream(runner, readFileSync(transcript, 'utf8'), { preserveReport: true });
  const reportPath = facts.report === null ? null : join(dir, 'report.md');
  if (reportPath !== null) writeFileSync(reportPath, facts.report!.replace(/(?:\r?\n)*$/, '\n'));

  let error: string | null = null;
  let delivery: ApplyDelivery = { requestId, requestChanged: false, applied: false, closed: false };
  if (exit.code !== 0 || exit.timedOut || facts.error || facts.report === null) {
    error = 'runner did not finish cleanly';
  } else {
    const report = parseApplyReport(facts.report, questionCount);
    if (!report) {
      error = 'invalid or missing Applied or Unclear section';
    } else {
      try {
        delivery = finishApplyReplies({
          home, cwd, now: new Date(), identity: { harness: 'bosun', session: `${runId}-finish`, origin: 'agent-inferred' },
        }, batch, report);
      } catch (caught) {
        error = `could not finish applying replies: ${caught instanceof Error ? caught.message : String(caught)}`;
      }
    }
  }
  const record: ApplyRecord = {
    runId, dir, reportPath, clean: error === null,
    runner, model: { requested: model, reported: facts.model },
    thinking: { requested: flags.thinking ?? null, reported: facts.thinking },
    startedAt, wallMs, exit, usage: facts.usage, costUsd: facts.costUsd, turns: facts.turns, extra: facts.extra,
    ...delivery,
  };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(record, null, 2) + '\n');
  const outcome = error ? 'failed' : !delivery.requestChanged ? 'nothing delivered'
    : delivery.closed ? 'applied and closed' : delivery.applied ? 'applied; request left open' : 'no confirmed application; request left open';
  return {
    code: error === null ? 0 : 1,
    stdout: flags.json ? jsonLine(record) : `request ${requestId}: ${outcome}\n`,
    stderr: error === null ? '' : `lb: bosun --apply-replies: ${error}; see ${dir}\n`,
  };
}
