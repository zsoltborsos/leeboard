# Leeboard — Tasks

Only current, evidence-backed work belongs here. Remove completed tasks rather than
keeping a history; `CURRENT_STATE.md` and git record what landed.

## Next

- Upload `docs/brand/leeboard-social.png` as the repository's social preview
  (Settings → General; the API cannot set it).
- Rerun the opt-in speed test on an idle machine:
  `env -u CI LEEBOARD_PERF=1 npx vitest run test/perf.test.ts`. On 25 Nov `lb brief`
  measured 372–412 ms against its 200 ms budget, on `main` and on a branch alike, with
  a load average around 10 on 8 cores (bare `node -e 0` took 70–200 ms). If it still
  fails when idle, find the commit that pushed it over.
- Queued in Helmraiser (tests-lens scout, 2026-11-30), test-only:
  `usage-renderer-sample-boundary` (the usage table checks the `(n<10)` flag at 9 and 10)
  and `bosun-idle-text-quick-pass` (the idle text-mode Bosun test proves the quick pass
  persists an expiry).

## Later

From the 25 Nov architecture review; explore before committing to them.

- Project registry: one module owns the `projects/<name>/` layout and the
  `project:<name>` scope string; rename and remove become its operations.
