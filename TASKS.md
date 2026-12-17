# Leeboard — Tasks
<!-- state-files: 1 -->
Next free ID: T9

Only current, evidence-backed work belongs here. Remove completed tasks rather than
keeping a history; `CURRENT_STATE.md` and git record what landed.

## Next

### T3 Keep holds and the inbox in a full brief
- Status: doing
- Updated: 2026-12-17
- Summary: Print short ids, never trim holds or the inbox, and raise the brief's cap to 12,000 characters.

**Evidence:** on a real store the median brief is about 7,900 of its 8,000 characters, and the
busiest project's brief omits most of its rules and some inbox items. Full ids take about a
third of the text. Helmraiser task `brief-short-ids`.

**Acceptance:** the task's verify steps and every gate pass.

### T4 Enforce holds inside lb
- Status: doing
- Updated: 2026-12-17
- Summary: Add `lb guard <tag> -- <command>` and a git pre-push hook installer, so holds bind in every harness.

**Evidence:** about 1 in 6 commands that paired `lb check` with a push or merge ignored the
check's exit code (`lb check …; gh pr merge …`). Helmraiser task `lb-guard-and-pre-push`,
after T3.

**Acceptance:** the task's verify steps and every gate pass.

### T5 Record timing, trims, blocking holds and lookups in usage
- Status: doing
- Updated: 2026-12-17
- Summary: Add timing, brief trims and blocking hold ids to usage records, and record `show` and `search`.

**Evidence:** the usage log cannot say whether `brief` is fast in real use, how much it trims,
which holds block, or how often entries are looked up. Helmraiser task
`usage-timing-and-lookups`, after T4.

**Acceptance:** the task's verify steps and every gate pass.

### T6 Add a codex runner to Bosun
- Status: doing
- Updated: 2026-12-17
- Summary: Let Bosun's full pass and its trials run through `codex exec`.

**Evidence:** the pass runs only through `pi` or `claude -p`; a Codex runner gives a fallback
and lets trials compare Codex models. Helmraiser task `bosun-codex-runner`, after T5. A trial
with a cheap Codex model follows once it lands.

**Acceptance:** the task's verify steps and every gate pass.

### T7 Review the owner's backlog nightly
- Status: doing
- Updated: 2026-12-17
- Summary: A nightly Bosun mode closes what is provably done and asks the owner at most five questions in one inbox request.

**Evidence:** the owner's review backlog grows unread, and Bosun's daily report repeats the
same stale holds and contradictions. Helmraiser task `bosun-owner-review`, after T6.

**Acceptance:** the task's verify steps and every gate pass.

### T8 Apply the owner's replies within ten minutes
- Status: doing
- Updated: 2026-12-17
- Summary: A cheap ten-minute timer applies the owner's answers to the decisions request.

**Evidence:** answers should not wait a day, and a check that finds no new reply must start no
agent. Helmraiser task `bosun-apply-replies`, after T7.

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
