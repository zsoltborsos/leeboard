import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPLY_PROMPT_TEMPLATE, parseApplyReport, renderApplyPrompt } from '../bosun/apply-prompt.js';
import {
  type ApplyDelivery, APPLY_FAILURE_REASON, checkApplyFailureCap, confirmPendingReplies, finishApplyReplies,
  type PendingOwnerReplies, recordApplyFailure,
} from '../bosun/owner-decisions.js';
import { buildInvocation, parseStream, runAgent, validateRunnerOptions } from '../bosun/runner.js';
import type { Ctx } from '../context.js';
import { timestamp } from '../entry.js';
import { usageError } from '../errors.js';
import { jsonLine, ok, type RunResult } from '../result.js';
import { listEntries } from '../store.js';
import type { FullContext, FullFlags, RunRecord } from './bosun-full.js';
import { noNewReply } from './bosun.js';

type ApplyFlags = Pick<FullFlags, 'runner' | 'model' | 'thinking' | 'timeout' | 'json'>;
type ApplyRecord = Omit<RunRecord, 'mirror'> & ApplyDelivery & { dir: string; reportPath: string | null };

export async function bosunApplyCommand(
  { home, cwd, env }: FullContext, flags: ApplyFlags, candidate: PendingOwnerReplies,
): Promise<RunResult> {
  const requestId = candidate.request.id;
  const confirmed = confirmPendingReplies(home, candidate);
  if (confirmed.length === 0) return noNewReply(flags.json);

  const now = new Date();
  const startedAt = timestamp(now);
  const runId = `apply-${startedAt.replace(/[-:]/g, '')}-${randomBytes(4).toString('hex')}`;
  const actor: Ctx = {
    home, cwd, now, identity: { harness: 'bosun', session: `${runId}-finish`, origin: 'agent-inferred' },
  };
  const batch = { ...candidate, replies: confirmed.map(({ reply }) => reply) };
  const fresh = confirmed.filter(({ stale }) => !stale).map(({ reply }) => reply);
  const stale = confirmed.filter(({ stale }) => stale).map(({ reply }) => reply);
  if (fresh.length === 0) {
    const delivery = finishApplyReplies(actor, batch, { appliedText: 'none', unclearText: 'none', applied: false, allApplied: false }, stale);
    return ok(flags.json ? jsonLine({ clean: true, ...delivery }) : delivery.requestChanged
      ? `request ${requestId}: the questions changed after this reply; please answer again\n` : `request ${requestId}: nothing delivered\n`);
  }
  const capped = checkApplyFailureCap(actor, batch);
  if (capped) return ok(flags.json ? jsonLine({ skipped: true, reason: APPLY_FAILURE_REASON, requestId, notify: capped.notify })
    : `${APPLY_FAILURE_REASON}\n`);

  const { runner, model } = validateRunnerOptions(flags.runner ?? '', flags.model ?? '', flags.thinking, 'apply-replies');
  const timeout = flags.timeout === undefined ? 30 : Number(flags.timeout);
  if (!(Number.isFinite(timeout) && timeout > 0)) throw usageError('--timeout must be a positive number of minutes');

  const dir = join(home, 'state', 'bosun', runId);
  const promptFile = join(dir, 'prompt.md');
  const transcript = join(dir, 'transcript.jsonl');
  let questionCount: number;
  let agentExit: Awaited<ReturnType<typeof runAgent>>;
  try {
    const { prompt, questionCount: renderedQuestionCount } = renderApplyPrompt(
      readFileSync(APPLY_PROMPT_TEMPLATE, 'utf8'), { ...batch, replies: fresh }, listEntries(home),
    );
    questionCount = renderedQuestionCount;
    const invocation = buildInvocation({
      runner, model, thinking: flags.thinking, home, session: runId, env,
      prompt, promptFile, kickoff: 'Apply the new Bosun owner replies now.',
    });

    mkdirSync(dir);
    writeFileSync(promptFile, prompt);
    agentExit = await runAgent(invocation, {
      transcript, stderr: join(dir, 'stderr.log'), timeoutMs: Math.round(timeout * 60_000),
    });
  } catch (error) {
    try {
      recordApplyFailure({ ...actor, now: new Date() }, batch);
    } catch (caught) {
      const message = error instanceof Error ? error.message : String(error);
      const detail = caught instanceof Error ? caught.message : String(caught);
      throw usageError(`${message}; could not record the failed attempt: ${detail}`);
    }
    throw error;
  }
  const { wallMs, ...exit } = agentExit;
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
        delivery = finishApplyReplies({ ...actor, now: new Date() }, batch, report, stale);
      } catch (caught) {
        error = `could not finish applying replies: ${caught instanceof Error ? caught.message : String(caught)}`;
      }
    }
  }
  if (error !== null) {
    try {
      recordApplyFailure({ ...actor, now: new Date() }, batch);
    } catch (caught) {
      error += `; could not record the failed attempt: ${caught instanceof Error ? caught.message : String(caught)}`;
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
