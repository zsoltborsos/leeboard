# Leeboard — Tasks
<!-- state-files: 1 -->
Next free ID: T23

Only current, evidence-backed work belongs here. Remove completed tasks rather than
keeping a history; `CURRENT_STATE.md` and git record what landed.

## Next

### T18 Count reply-check startup failures toward the retry cap
- Status: doing
- Updated: 2026-12-19
- Summary: Fix KI-1: a reply check that fails before its agent starts counts toward the three-attempt cap.

**Evidence:** KI-1 in `docs/known-issues.md`. Helmraiser task `bosun-count-reply-startup-failures` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T19 Start the reply check when the owner replies
- Status: doing
- Updated: 2026-12-19
- Summary: Replace the ten-minute reply timer with a systemd path unit on a marker that `lb reply` writes when the owner answers the decisions request; retry on failure, with a daily backstop.

**Evidence:** The timer starts 144 checks a day for about one reply a day. Helmraiser task `bosun-reply-trigger`, after T18 (both edit the apply code and its tests).

**Acceptance:** the task's verify steps and every gate pass.

### T20 Reject an empty entry id
- Status: doing
- Updated: 2026-12-19
- Summary: `lb purge ""` deletes the only entry in a one-entry store, because an empty id is a prefix of every id.

**Evidence:** Reproduced on a temporary store on 19 Dec. Helmraiser task `reject-empty-entry-id` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T21 Keep session cursors out of unfinished log records
- Status: doing
- Updated: 2026-12-19
- Summary: `brief` and the first `delta` set the session cursor at the raw log size, which can fall inside a record still being written, so that record is never delivered.

**Evidence:** Helmraiser task `session-cursors-stop-at-complete-log-records` (from a scout draft).

**Acceptance:** the task's verify steps and every gate pass.

### T22 Stop reporting mirrored notes as deleted when a directory cannot be read
- Status: doing
- Updated: 2026-12-19
- Summary: The memory mirror treats every directory-read error as an empty directory, so Bosun can be told notes were deleted.

**Evidence:** Helmraiser task `bosun-mirror-refuse-unreadable-directories` (from a scout draft).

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
