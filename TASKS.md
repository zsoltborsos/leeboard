# Leeboard — Tasks
<!-- state-files: 1 -->
Next free ID: T29

Only current, evidence-backed work belongs here. Remove completed tasks rather than
keeping a history; `CURRENT_STATE.md` and git record what landed.

## Next

### T23 Refuse surplus command arguments
- Status: doing
- Updated: 2026-12-19
- Summary: `lb release A B` releases only A and exits 0 (reproduced on 19 Dec); fixed-arity commands must reject extra positionals.

**Evidence:** Helmraiser task `reject-extra-fixed-command-arguments` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T24 Reject agent-only flags in Bosun quick mode
- Status: doing
- Updated: 2026-12-19
- Summary: `lb bosun --runner codex --model x` without a mode silently runs quick maintenance (reproduced on 19 Dec).

**Evidence:** Helmraiser task `reject-agent-flags-in-bosun-quick-mode` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T25 Block hold checks when an in-scope entries directory cannot be read
- Status: doing
- Updated: 2026-12-19
- Summary: `lb check` and `lb guard` treat an unreadable entries directory as clear; they must fail closed, as they do for an unreadable hold file.

**Evidence:** Helmraiser task `block-hold-check-on-scope-scan-error` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T26 Show changes to hold conditions, holders and targets in the owner digest
- Status: doing
- Updated: 2026-12-19
- Summary: Revisions record only title, body and scope, so `lb review` hides changes to `blocks`, `release`, `until`, `holder` and `to`.

**Evidence:** Helmraiser task `review-report-kind-specific-revisions` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T27 Keep Pi and Claude full passes in a relative LEEBOARD_HOME store
- Status: doing
- Updated: 2026-12-19
- Summary: With a relative store path, the Pi and Claude runners write to a nested store.

**Evidence:** Helmraiser task `bosun-full-relative-home-all-runners` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T28 Refuse a project rename blocked by a hidden Markdown file before moving entries
- Status: doing
- Updated: 2026-12-19
- Summary: A hidden `.md` file in the source entries directory is found only after entries moved, leaving both registrations.

**Evidence:** Helmraiser task `project-rename-preflight-hidden-markdown` (from a scout draft).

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
