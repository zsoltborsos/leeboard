# Leeboard — Tasks

Only current, evidence-backed work belongs here. Remove completed tasks rather than
keeping a history; `CURRENT_STATE.md` and git record what landed.

## Next

- Helmraiser `successor-module`: Successor resolution moves to `src/successor.ts`, and
  delta and review share its annotation (architecture review, 11 Dec, candidate 2).
- Upload `docs/brand/leeboard-social.png` as the repository's social preview
  (Settings → General; the API cannot set it).
- Rerun the opt-in speed test on an idle machine:
  `env -u CI LEEBOARD_PERF=1 npx vitest run test/perf.test.ts`. On 25 Nov `lb brief`
  measured 372–412 ms against its 200 ms budget, on `main` and on a branch alike, with
  a load average around 10 on 8 cores (bare `node -e 0` took 70–200 ms). If it still
  fails when idle, find the commit that pushed it over. On 7 Dec, at load ~11, it measured
  `brief` 587 ms and `check` ~250 ms: inconclusive. Run it only when the owner says the
  machine is quiet. At the same time, watch `test/cli.test.ts` "the built CLI (spawned)
  … exits with the code of the command": it hit its 5 s timeout once at load ~15 on
  10 Dec and passed on rerun.

## Later

From the 25 Nov architecture review; explore before committing to them.

- Project registry: one module owns the `projects/<name>/` layout and the
  `project:<name>` scope string; rename and remove become its operations.
