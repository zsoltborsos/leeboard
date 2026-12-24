# Changelog

All notable changes to Leeboard are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - Unreleased

First public release.

### Added

- A central store of small markdown entries (`~/.leeboard`, or `LEEBOARD_HOME`) in six
  kinds: rule, grant, hold, reference, handoff and request, scoped `global`, `machine` or
  `project:<name>`. One file per entry, written atomically, with an append-only change
  log and credential-like text rejected before anything is written.
- `lb` (also installed as `leeboard`): `init`, `add`, `hold`, `grant`, `handoff`,
  `request`, `release`, `ack`, `reply`, `close`, `revoke`, `supersede`, `revise`, `show`,
  `list`, `search`, and `project add|rename|remove|list`. Every command accepts `--json`.
  Ids may be given as a unique prefix or as their four-character hash.
- `lb ack` and `lb close` accept `--note <text>` to record the outcome in the entry body.
- A flag the command does not take exits 1 (`--<flag> does not apply to 'lb <command>'`)
  instead of being ignored.
- Harness `external`, for a tool writing on behalf of an outside person: it may create
  requests only, never `user-stated` (exit 6 otherwise), and is filtered like any other
  harness by `lb list --harness external --session <key>`.
- `lb project rename` is refused to Bosun and Helmraiser (exit 6), before any entries or
  project metadata are changed.
- Identity falls back to `CLAUDE_CODE_SESSION_ID` (`claude-code`) or `PI_SESSION_ID`
  (`pi`) when neither flags nor `LEEBOARD_HARNESS`/`LEEBOARD_SESSION` give one.
- `lb --version` (alias `-v`) prints the installed package version.
- `lb brief`, a session-start orientation, and `lb delta`, what other sessions changed
  since this session's brief.
- `lb check --blocks <tag>`, a gate that exits 3 while an active hold blocks the tag.
- `lb guard <tag> -- <command>` runs the command only when the hold check clears,
  relays the command's exit status, and records the check as guarded.
- `lb hooks install|remove` manages a Git pre-push hook that enforces push holds,
  preserving any existing hook not owned by Leeboard.
- `lb purge <id>…` and `lb purge --closed [--days <n>]`: delete entries for good, on the
  owner's word, logging one `purged` line. Bosun and unattended runners cannot purge.
- `lb list` and `lb search` show active entries only; `--all` adds closed ones. A list
  filtered by `--session` or `--harness` still shows every status.
- Entries still active on disk past `until` are excluded from active list/search views
  and displayed as `lapsed` in all-status views and show (text/JSON); supersede chains
  ending at a lapsed entry have no current entry.
  `lb list --status lapsed` selects them. This is display-only; reads change neither
  entries nor log, and Bosun still persists `expired`. A lapsed entry is not active:
  `release`, `ack`, `close`, `reply`, `revoke`, `revise` and `supersede` refuse it
  (exit 5), and Bosun expires it whatever its kind. A write whose `until` has already
  passed exits 1. `supersede` also refuses a replacement that is not active (exit 5).
- `lb review`, the owner's digest of new, changed and closed entries (new entries name
  their creator; changed and closed ones name who made the change), and `lb usage`,
  which reports elapsed brief and check timing, brief trims, blocking hold ids, and
  show/search usage with sample sizes. Search text is never logged.
- `lb review` shows the owner's digest without moving the cursor unless `--mark-seen` is given.
- In-place revision of entries with archived previous versions, and a store-wide lock for
  revisions and lifecycle changes.
- Project resolution through the git main checkout (so worktrees share a project),
  registered paths and git remotes.
- `lb project add` now takes the store lock.
- Harness identities `claude-code`, `pi`, `helmraiser`, `funkyoctopus`, `bosun` and
  `user`, with restrictions for unattended runners: no holds or grants, and changes only
  to their own entries.
- Bosun, the librarian: a deterministic quick pass (`lb bosun`) and an LLM full pass
  (`lb bosun --full`, through `pi`, `claude -p` or `codex exec`) that mirrors Claude Code
  memory notes, merges duplicates, re-scopes and tightens entries, and writes a report.
  `scripts/bosun-trial.mjs`, a scorer and a synthetic fixture (`trials/bosun/`) for
  comparing models. Codex can be selected for both the daily pass and trials.
- Nightly `lb bosun --review` closes work with concrete evidence and delivers up to
  five questions in one inbox request, with an optional desktop alert on changes.
- `lb bosun --apply-replies` applies new owner replies and records what was applied
  or unclear. When enabled, a systemd path unit starts a reply check on a
  qualifying owner reply, without starting an agent when there is no new reply.
  A failed service run is retried after ten minutes. Bosun skips stale replies
  and stops retrying after three failures on the same reply. A `user-stated`
  revoke must cite a Bosun request whose decisions name the entry by full id and
  have a current owner reply.
- A systemd user timer for a daily Bosun pass that commits and pushes the store
  (`deploy/`).
- The `memory` and `catchup` agent skills (`skills/`).

### Changed

- `lb brief` uses four-character IDs in text (full IDs when short IDs would be ambiguous)
  and raises the budget to 12,000 characters without trimming holds, the inbox or repo state.
