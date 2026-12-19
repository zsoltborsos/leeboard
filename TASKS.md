# Leeboard — Tasks
<!-- state-files: 1 -->
Next free ID: T18

Only current, evidence-backed work belongs here. Remove completed tasks rather than
keeping a history; `CURRENT_STATE.md` and git record what landed.

## Next

### T9 Keep the review backlog when a pending reply freezes the nightly review
- Status: doing
- Updated: 2026-12-19
- Summary: Fix KI-7: a frozen nightly review that had new questions must not mark the changes behind them as seen.

**Evidence:** KI-7 in `docs/known-issues.md`. Helmraiser task `bosun-frozen-review-retain-backlog`.

**Acceptance:** the task's verify steps and every gate pass.

### T10 Let only the reply-applying Bosun run revoke an owner's entry
- Status: doing
- Updated: 2026-12-19
- Summary: Fix KI-9: limit Bosun's revoke exception to apply runs citing an open decisions request.

**Evidence:** KI-9 in `docs/known-issues.md`. Helmraiser task `bosun-revoke-apply-only`, after T9
(both edit the design notes). The nightly review and reply timer stay off until both land.

**Acceptance:** the task's verify steps and every gate pass.

### T11 Keep changes made during a full Bosun pass eligible for the next pass
- Status: doing
- Updated: 2026-12-19
- Summary: Save the log offset from before a full pass, so entries written while it runs are not skipped by the next `--if-changed` run.

**Evidence:** `bosunFull` stores the log size after its agent exits, and `fullPassNeeded` looks only past that offset. Helmraiser task `bosun-full-preserve-inflight-changes` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T12 Skip corrupt change-log records that are valid JSON
- Status: doing
- Updated: 2026-12-19
- Summary: Validate each change-log record's shape, so a line such as `null` no longer makes `lb review` fail.

**Evidence:** `readLogSince` catches JSON syntax errors but casts every parsed value to a log record unchecked. Helmraiser task `log-reject-invalid-record-shapes` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T13 Correct the Node minimum in AGENTS.md
- Status: doing
- Updated: 2026-12-19
- Summary: AGENTS.md says Node 25; `package.json` requires Node 26 or later.

**Evidence:** Helmraiser task `docs-agent-node-minimum` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T14 Explain in CLI help why hold checks and project removal can refuse
- Status: doing
- Updated: 2026-12-19
- Summary: The help understates when `lb check` exits 3 and when `lb project remove` refuses.

**Evidence:** Helmraiser task `docs-cli-help-check-and-project-remove` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T15 Refuse `lb project` flags and arguments a subcommand does not use
- Status: doing
- Updated: 2026-12-19
- Summary: Fix KI-11: reject `--remote` outside `add`, `--path` on `list`, and extra positional arguments, before any store change.

**Evidence:** KI-11 in `docs/known-issues.md`. Helmraiser task `project-subcommand-argument-validation` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T16 Keep consumed replies out of self-cited Bosun apply prompts
- Status: doing
- Updated: 2026-12-19
- Summary: Fix KI-2: when a question names the decisions request itself, point to the request summary instead of serializing its body.

**Evidence:** KI-2 in `docs/known-issues.md`. Helmraiser task `bosun-apply-omit-self-cited-reply-history` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T17 Give every entry id a slug
- Status: doing
- Updated: 2026-12-19
- Summary: Fix KI-12: `makeId` falls back to the slug `entry` when a title has no ASCII letters or digits, so the id matches the documented format and citations to it are recognized.

**Evidence:** KI-12 in `docs/known-issues.md`. Helmraiser task `entry-id-fallback-slug` (replaces a scout draft that loosened citation matching instead).

**Acceptance:** the task's verify steps and every gate pass.

### T1 Set the repository's social preview image
- Status: waiting
- Updated: 2026-12-16
- Summary: The project's preview image still has to be uploaded on GitHub by the owner.

**Evidence:** `docs/brand/leeboard-social.png` exists, but GitHub's API cannot set a
social preview; it has to be uploaded under Settings → General.

**Acceptance:** a link to the repository shows `leeboard-social.png` as its preview.

### T2 Rerun the opt-in speed test on an idle machine
- Status: waiting
- Updated: 2026-12-16
- Summary: Check that Leeboard's session-start summary is still fast enough, once the test machine is quiet.

**Evidence:** on 25 Nov `lb brief` measured 372–412 ms against its 200 ms budget, on
`main` and on a branch alike, on a heavily loaded machine (bare `node -e 0` took
70–200 ms). On 7 Dec, again under heavy load, it measured `brief` 587 ms and `check`
~250 ms: inconclusive. Timing under load proves nothing, so the run waits for the owner
to say the machine is quiet. Run it with
`env -u CI LEEBOARD_PERF=1 npx vitest run test/perf.test.ts`. At the same time, watch
`test/cli.test.ts` "the built CLI (spawned) … exits with the code of the command": it
hit its 5 s timeout once under heavy load on 10 Dec and passed on rerun.

**Acceptance:** the perf tests pass on an idle machine, or the commit that pushed
`brief` over its budget is found and fixed.

## Later

Not tasks: ideas from the 11 Dec architecture review, checked again on 12 Dec and not
worth doing now.

- One context type for every command (lazy identity, clock and stdin as fields). Per-command
  flags already landed; the `() => Ctx` thunks are deliberate (validate before identity).
- A cheap counts path for brief's owner-review line. Brief took ~120 ms on the real store
  (14 changes pending) and ~225 ms with the whole 1,411-line log unreviewed: revisit if
  the owner's backlog routinely grows that large.
- Inject the Bosun full pass's agent launcher. Its PATH-shim tests take 2.5 s, so the
  payoff is small.
