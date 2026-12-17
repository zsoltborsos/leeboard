import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { finishOwnerReview, type OwnerReviewDelivery, readOpenDecisionsRequest, reserveOwnerReviewOrder } from '../bosun/owner-decisions.js';
import { parseDecisions, readLatestFullReviewSections, renderReviewPrompt, REVIEW_PROMPT_TEMPLATE } from '../bosun/review-prompt.js';
import { buildInvocation, parseStream, runAgent, validateRunnerOptions } from '../bosun/runner.js';
import type { Ctx } from '../context.js';
import { assertNoCredentials } from '../credentials.js';
import { isValidTarget, timestamp } from '../entry.js';
import { usageError } from '../errors.js';
import { logSize, readLogSince } from '../log.js';
import { jsonLine, type RunResult } from '../result.js';
import type { FullContext, FullFlags, RunRecord } from './bosun-full.js';
import { bosun } from './bosun.js';
import { renderReview, reviewDetails } from './review.js';

type ReviewFlags = Pick<FullFlags, 'runner' | 'model' | 'thinking' | 'timeout' | 'json'> & { decisionsTo?: string };

type ReviewRecord = Omit<RunRecord, 'mirror'> & OwnerReviewDelivery & {
  dir: string;
  reportPath: string | null;
  closed: number;
  decisions: number;
  omittedDecisions: number;
};

function countClosures(home: string, cutoff: number, runId: string): number {
  const ids = new Set<string>();
  for (const line of readLogSince(home, cutoff).lines) {
    if (line.harness !== 'bosun' || line.session !== runId || line.event !== 'status') continue;
    if ((line.kind === 'hold' && line.status === 'released')
        || ((line.kind === 'handoff' || line.kind === 'request') && line.status === 'done')) ids.add(line.id);
  }
  return ids.size;
}

export async function bosunReviewCommand(context: FullContext, flags: ReviewFlags): Promise<RunResult> {
  const { runner, model } = validateRunnerOptions(flags.runner ?? '', flags.model ?? '', flags.thinking, 'review');
  const timeout = flags.timeout === undefined ? 30 : Number(flags.timeout);
  if (!(Number.isFinite(timeout) && timeout > 0)) throw usageError('--timeout must be a positive number of minutes');
  const target = flags.decisionsTo;
  assertNoCredentials({ 'decisions-to': target });
  if (target === undefined || !isValidTarget(target)) {
    throw usageError('bosun --review needs --decisions-to project:<name>, session:<id>, harness:<name> or any');
  }

  const home = resolve(context.cwd, context.home);
  const ctx = { ...context.ctx(), home };
  const startedAt = timestamp(ctx.now);
  const runId = `review-${startedAt.replace(/[-:]/g, '')}-${randomBytes(4).toString('hex')}`;
  const dir = join(home, 'state', 'bosun', runId);
  const promptFile = join(dir, 'prompt.md');
  // Acknowledge only bytes that predate this run, not changes made during it.
  const cutoff = logSize(home);
  const digest = renderReview(reviewDetails(ctx, { peek: true }));
  const full = readLatestFullReviewSections(home);
  const request = readOpenDecisionsRequest(home, ctx.now);
  const staleHolds = bosun(ctx, { dryRun: true }).staleHolds;
  const prompt = renderReviewPrompt(readFileSync(REVIEW_PROMPT_TEMPLATE, 'utf8'), {
    runId, today: startedAt.slice(0, 10), digest, full, request, staleHolds,
  });
  const invocation = buildInvocation({
    runner, model, thinking: flags.thinking, home, session: runId, env: context.env,
    prompt, promptFile, kickoff: 'Run the Bosun owner review now.',
  });

  mkdirSync(join(home, 'state', 'bosun'), { recursive: true });
  mkdirSync(dir);
  writeFileSync(promptFile, prompt);
  const transcript = join(dir, 'transcript.jsonl');
  const runOrder = reserveOwnerReviewOrder(ctx);
  const { wallMs, ...exit } = await runAgent(invocation, {
    transcript, stderr: join(dir, 'stderr.log'), timeoutMs: Math.round(timeout * 60_000),
  });
  const facts = parseStream(runner, readFileSync(transcript, 'utf8'), { preserveReport: true });
  const reportPath = facts.report === null ? null : join(dir, 'report.md');
  if (reportPath !== null) writeFileSync(reportPath, facts.report!.replace(/(?:\r?\n)*$/, '\n'));

  let error: string | null = null;
  let delivery: OwnerReviewDelivery = { requestId: request?.id ?? null, requestChanged: false };
  let decisions = 0;
  let omittedDecisions = 0;
  if (exit.code !== 0 || exit.timedOut || facts.error || facts.report === null) {
    error = 'runner did not finish cleanly';
  } else {
    const parsed = parseDecisions(facts.report);
    if (!parsed) {
      error = 'invalid or missing Decisions section';
    } else {
      const actor: Ctx = {
        ...ctx, now: new Date(), identity: { harness: 'bosun', session: `${runId}-finish`, origin: 'agent-inferred' },
      };
      try {
        delivery = finishOwnerReview(actor, target, parsed, cutoff, runOrder);
        if (!delivery.superseded) {
          decisions = parsed.questions.length;
          omittedDecisions = parsed.omitted;
        }
      } catch (caught) {
        error = `could not finish owner review: ${caught instanceof Error ? caught.message : String(caught)}`;
      }
    }
  }
  const closed = countClosures(home, cutoff, runId);
  const record: ReviewRecord = {
    runId, dir, reportPath, clean: error === null,
    runner, model: { requested: model, reported: facts.model },
    thinking: { requested: flags.thinking ?? null, reported: facts.thinking },
    startedAt, wallMs, exit, usage: facts.usage, costUsd: facts.costUsd, turns: facts.turns, extra: facts.extra,
    closed, decisions, omittedDecisions, ...delivery,
  };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(record, null, 2) + '\n');
  const superseded = delivery.superseded ? 'A newer review already delivered; nothing to deliver.\n' : '';
  const summary = `closed ${closed}, decisions ${decisions}, request ${delivery.requestId ?? 'none'}\n`;
  const diagnostic = error ?? delivery.warning;
  return {
    code: error === null ? 0 : 1,
    stdout: flags.json ? jsonLine(record) : summary + superseded,
    stderr: diagnostic ? `lb: bosun --review: ${diagnostic}; see ${dir}\n` : flags.json ? superseded : '',
  };
}
