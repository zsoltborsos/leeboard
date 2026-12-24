# Leeboard — Current State
<!-- state-files: 1 -->
As of: 2026-12-24 (main @ d6aff41)

## Summary
Leeboard 0.1.0 is feature-complete for its first public release and not yet tagged.
Agents share one store of small notes (rules, grants, holds, references, handoffs,
requests) through the `lb` command, and read a short brief of them at session start.
Holds can block a push, merge or deploy; `lb check` reports them before the action.
Bosun, the librarian, expires old entries daily and can run an LLM pass to tidy the store.
Unattended runners and tools writing for outside people have restricted permissions.
All gates pass. Open work: the repository's social preview image (owner) and a speed
recheck on an idle machine (see `TASKS.md`).

## What works

- **Store and entries.** Six entry kinds (rule, grant, hold, reference, handoff, request)
  in `global`, `machine` and `project:<name>` scopes, one atomically written markdown
  file each, with an append-only `log.jsonl`. Credential-like text is rejected before
  writing on every field a command writes. See `docs/design.md` sections 2–5.
  Changes to existing stored entries (lifecycle, revise, supersede, expiry, purge,
  project rename and remove) go through `changeStore` in `src/change.ts`: owner
  permission, the store lock, and write-plus-log in one place. Successor resolution is
  pure and lives in `src/successor.ts`, with the annotation, `→` target and JSON stripping
  that delta and review share.
  `src/entry.ts` spells the `project:<name>` scope (`projectScope`, `scopeProject`);
  `src/store.ts` owns the `projects/<name>/` layout (`projectDir`, `projectNames`); only
  `src/projects.ts` writes `project.md`, and `lb project add` takes the store lock.
- **CLI.** `lb` / `leeboard`: `init`, `add`, `hold`, `grant`, `handoff`, `request`,
  `release`, `ack`, `reply`, `close`, `revoke`, `supersede`, `revise`, `show`, `list`,
  `search`, `purge`, `brief`, `delta`, `check`, `review`, `usage`, `bosun`, and
  `project add|rename|remove|list`. Every command takes `--json`. `list` defaults to
  active entries; `--status` selects a status, and `--all` or an author filter shows
  every status when no status is selected. `search` defaults to active entries unless
  `--all` is given.
  Active views exclude lapsed entries; all-status views and `show` display them as
  `lapsed`, without changing the stored entry or log. Reads use the context clock;
  supersede chains ending at lapsed entries have no current replacement. Lifecycle
  commands, `revise` and `supersede` refuse a lapsed entry (exit 5); only Bosun expiry
  acts on it, for every kind. A create or revise whose `until` has passed exits 1.
  `supersede` also refuses a replacement that is not active (exit 5).
  `lb --version` / `lb -v` prints the installed package version. Each command accepts
  only its own flags plus `--json`, `--help`, `--cwd` and the identity flags; any other
  flag exits USAGE (`revise` refuses `--kind`, `--origin` and `--status` with its own message),
  and so do surplus positional arguments to fixed-arity commands.
  `lb ack` and `lb close` take an optional `--note` recording the outcome. `lb review`
  only shows the owner's digest, including which hold conditions, expiry, holder or inbox target
  a revision changed; `--mark-seen` moves the owner's cursor.
- **Command modules.** Every command entry point owns its finished `RunResult` through
  a required flags-object interface. Context is concrete except where validation must
  precede identity resolution; creation aliases share one create command. `src/run.ts`
  retains parsing, help/version, identity and
  clock context, routing and thrown-error mapping. `src/result.ts` supplies `RunResult`,
  `result`, `ok` and `jsonLine`; all command usage errors use `usageError` in
  `src/errors.ts`, including invalid usage-report cutoffs.
  Entry writes and `init` live in `src/commands/write.ts`, with one field mapping for
  creation and revision; projects live in `src/commands/project.ts`. Both modules load
  only on their routes, never for brief/delta/check. Bosun lazily loads its full-pass
  module only for `--full`. Review's enriched query is `reviewDetails`;
  purge's command remains separate from its store operation.
- **Revision.** `lb revise` changes an active entry in place and archives the previous
  version in `revisions/<id>.jsonl`. Revisions and lifecycle changes share a store-wide
  lock (`state/revision.lock`).
- **Purge.** `lb purge <id>…` and `lb purge --closed [--days <n>]` (default 30; a blank
  value is refused) delete
  entries for good, logging one body-free `purged` line; refused to Bosun and Helmraiser,
  and for ids an active entry still cites (`docs/design.md` section 4.1).
  `lb project remove <name>` unregisters a project with no entries left; `--path` drops
  stale paths. `lb project` refuses flags and extra arguments a subcommand does not use.
- **Actor policy.** Permissions live in `src/policy.ts`; project rename, like purge
  and project remove, is refused to Bosun and Helmraiser before writes.
  The `external` harness (a tool writing for an outside person) may create requests
  only, never `user-stated`.
- **Delivery.** `brief` (a 12,000-character budget, with short ids; holds and the inbox are never trimmed), `delta` and `check` are on the hot
  path: no network, no LLM, only `git` as a subprocess. `check` exits 3 for a blocking
  hold, for an unparseable hold file in scope, and for an in-scope entries directory it cannot read.
- **Enforcement.** `lb guard <tag> -- <command>` runs a command only when no hold blocks
  its tag, and `lb hooks install` adds a Git pre-push hook that enforces push holds.
- **Measurement.** `state/usage.jsonl` records brief, check, show and search calls with
  their timing, brief trims and blocking holds (never search text); `lb usage` reports them.
- **Bosun runners.** The full pass runs through `pi`, `claude` or `codex`. In a fixture trial
  on 17 Dec, a small Codex model at high reasoning scored 92 of 100 (two runs, no false
  retirements, about 5 minutes each), a usable fallback; at medium it scored 70.
- **Owner review.** `lb bosun --review` closes only provably finished holds, requests and
  handoffs, and keeps at most five owner questions in one decisions request. The daily
  job runs it after the full pass when its runner and model are configured.
- **Owner replies.** `lb bosun --apply-replies` applies the owner's replies to that request;
  `lb reply` to that request writes a marker that a systemd path unit watches, so the check
  starts when the owner replies, not on a timer. A failed check is retried ten minutes later,
  and the daily job runs one check before the review as a backstop. It starts no agent unless
  a new reply is waiting, and gives up on a reply after three failed attempts, including
  failures before the agent starts. Only that reply run may revoke an owner's
  entry, citing an open decisions request that names it and has the owner's reply. While a
  reply waits, the nightly review keeps its new questions for a later night. Open issues: `docs/known-issues.md`.
- **Harness integration.** Instructions plus the `memory` and `catchup` skills
  (`skills/`), and two Claude Code hooks documented in the README: a `compact`
  `SessionStart` re-brief and a `SubagentStart` brief injection that clears inherited session variables so it cannot move
  the parent session's `delta` cursor. The `helmraiser` harness
  has the unattended-runner restrictions in `docs/design.md` section 4.2.
- **Bosun.** The quick pass (`lb bosun`) and the full pass (`lb bosun --full`, through
  `pi`, `claude -p`, or `codex exec`, with `--if-changed` to skip idle days; an entry
  written while a pass runs still counts as new for the next one) including the Claude memory
  mirror. A timed-out runner's whole process group is force-killed after the grace period,
  even when the runner itself exits first. `deploy/` has a systemd user timer that runs it daily and commits and pushes
  the store (`deploy/README.md`).
- **Trials.** `scripts/bosun-trial.mjs` and the scorer `src/bosun/score.ts` compare
  models on the synthetic fixture in `trials/bosun/` (80 entries, a mirror watermark, a
  `global` scope over budget; see its README). On 2026-11-23, 2 runs each:
  `pi:opencode-go/deepseek-v4.1-flash:high` 98.8 ± 1.8, missing
  the semantic duplicate once; `claude:claude-sonnet-5-5:high` 95.0, putting uncited
  lines in its report both times. Neither made a false retirement or an unasked change.

## Gates

```bash
npm run build && npm test && npm run test:future && npm run typecheck
```

Build, typecheck and all 2,094 tests pass, including identity/validation ordering and
cold-process checks of route-only module loading; the future-clock suite passes
(2,092 tests, 2 skipped). `npm run check` runs every gate. `LEEBOARD_PERF=1 npm test` runs the opt-in timing tests.
Timing measurements on 25 Nov and 7 Dec were inconclusive under load; the idle-machine
recheck is still pending (see `TASKS.md`).

`scripts/removed-assertions.sh` counts `expect(` calls per test file between two
commits; run it on a rework diff before approving it again (`CONTRIBUTING.md`).
