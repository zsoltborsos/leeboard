# Leeboard — Tasks
<!-- state-files: 1 -->
Next free ID: T31

Only current, evidence-backed work belongs here. Remove completed tasks rather than
keeping a history; `CURRENT_STATE.md` and git record what landed.

## Next

### T29 Finish Bosun timeout cleanup when the runner exits first
- Status: in-progress
- Updated: 2026-12-20
- Summary: A timed-out Bosun run stops escalating to SIGKILL once the runner itself exits, so commands it started can keep running.

**Evidence:** in `src/bosun/runner.ts`, the runner's `close` event clears every timer, including the pending SIGKILL for the process group.

**Acceptance:** Helmraiser task `bosun-timeout-finish-process-group-cleanup` lands with a regression test.

### T30 Keep the sub-agent brief hook from moving the parent's cursor
- Status: in-progress
- Updated: 2026-12-20
- Summary: The documented SubagentStart hook omits `--session`, but an inherited session variable still advances the parent session's `lb delta` cursor.

**Evidence:** `resolveIdentity` in `src/identity.ts` falls back to `LEEBOARD_SESSION` and `CLAUDE_CODE_SESSION_ID`, which a hook inherits.

**Acceptance:** Helmraiser task `subagent-brief-preserve-parent-cursor` lands; the README hook preserves the parent cursor.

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
