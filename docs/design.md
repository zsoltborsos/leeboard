# Leeboard design

Leeboard is a shared, explicit memory and coordination board for coding agents. One
central store of small markdown entries is read by every agent harness at session start
and on demand. The CLI is `lb` (also installed as `leeboard`). Bosun is the librarian
that keeps the store small and current.

This document describes the current design. [README.md](../README.md) covers installing
and wiring it up; `lb --help` lists every command and flag.

## 1. Goals and non-goals

Goals:

1. One store of explicit, actionable notes that every harness reads and writes the same
   way, so what one session learns reaches the next, whichever tool it runs in.
2. Coordination between parallel sessions: holds, grants, handoffs and requests.
3. Agents write freely. A librarian (Bosun) keeps the store small, current and consistent,
   and the owner reviews a short "what changed" digest instead of approving every write.
4. Every harness stays fully functional without Leeboard. Claude Code auto-memory stays
   on and is mirrored in, not replaced.

Non-goals:

- No transcript ingestion, extraction pipeline, embeddings or per-turn recall.
- No project plans or status. Those live in each repository's `TASKS.md` and
  `CURRENT_STATE.md` (section 9).
- No code facts: anything an agent can read from the repository when it needs it.
- No real-time coordination of agents editing the same files. Worktrees and ownership
  grants cover that.

## 2. What earns an entry

An entry must pass all three:

1. **It changes what an agent does**: a do/don't, who may act, when not to act, or
   where/how.
2. **It cannot be read from the repository or a tool at the moment it is needed.** Code
   facts, module layout, config defaults and `--help` output stay where they are.
3. **It has an author and an end condition**: until revoked, until a date, until an
   event, or consumed once.

A defect whose fix is scheduled belongs in `TASKS.md` or a handoff, not in the store.

Every active entry costs every future session a line of attention, which is why the test
is strict and why Bosun enforces a line budget (section 10).

## 3. Entry kinds, scopes and targets

| Kind | Meaning | Ends when | Example |
|---|---|---|---|
| `rule` | Do / don't | Revoked or superseded | Set `-o pipefail` before chaining tests into `git commit` |
| `grant` | Who may do what; ownership; working agreement | Revoked or reassigned | `api-reviewer` owns review and merge for the `api` repository |
| `hold` | Don't do X while Y | Released, or `until` passes | No deploys while the database migration runs |
| `reference` | Where / how; environment and ops facts | Superseded; verified on use | Staging is reached through the VPN host in `~/.ssh/config` |
| `handoff` | One session passes work to whoever picks it up next | Acknowledged (consumed once) | Continue the checkout refactor from branch X; tests red in Y |
| `request` | Addressed to an agent or role; needs a reply | Replied to and closed | Review the diff on branch Z with fresh context |

**Scopes.** `global` is for guidance intended to apply everywhere, `machine` labels
facts intended for one computer, and `project:<name>` applies to one registered
project. Leeboard reads both `global` and `machine` from the selected store without
checking which computer it is running on. Machine-scoped entries are tracked store
data under `machine/entries/`, not part of the git-ignored `state/` directory. When
you use a clone or restored copy of the store on another computer, `lb brief` can
show those entries and `lb check` still blocks matching tags on active holds.

**Targets.** Handoffs and requests carry `to:`. A target is `project:<name>`,
`session:<id>`, `harness:<name>` or `any`.

**Statuses.** `active`, `released`, `revoked`, `superseded`, `done`, `retired`, `expired`.
An entry is *active* when its status is `active` and its `until`, if any, has not passed.
A date-only `until` runs to the end of that UTC day. No command sets `retired`; it is
accepted when a file is read. An entry still stored as `active` past its `until` displays
as `lapsed` until Bosun writes `expired`. `lapsed` is display-only, never a stored status.

## 4. Entry file

One markdown file per entry, so concurrent writers never touch the same file.

```markdown
---
id: rule-set-pipefail-before-chaining-tests-into-7f3a
kind: rule
scope: global
status: active
title: Set pipefail before chaining tests into git commit
author:
  harness: claude-code
  session: d58c4a89-0000-0000-0000-000000000000
  origin: user-stated
created: 2026-10-17T14:02:11Z
updated: 2026-10-17T14:02:11Z
---
`tail` returns its own status, so `npm test | tail && git commit` commits on red.
Use `set -o pipefail` (or check the test exit code) before committing.
```

Required: `id`, `kind`, `scope`, `status`, `title`, `created`, `updated`. Optional, by kind:

| Field | Used by | Meaning |
|---|---|---|
| `until` | any (mostly hold, handoff) | ISO date or date-time after which the entry stops being active; must not already have passed when written |
| `release` | hold (required) | When the hold ends, in words |
| `blocks` | hold | Action tags a gate checks, for example `[push, deploy]` |
| `holder` | grant (required) | Who holds the grant |
| `to` | handoff, request (required) | Target (section 3) |
| `supersedes` | any | Ids this entry replaces |

Ids are `<kind>-<slug of the title, up to 40 characters>-<4 hex digits>`. The kind prefix
lets a scan select files by name alone. Every command accepts a unique prefix of an id,
or its four-character hash when no id starts with it.

`author.harness` is one of `claude-code`, `pi`, `helmraiser`, `funkyoctopus`, `bosun`,
`user`, `external` (a tool writing for an outside person, section 4.2), or null. `author.origin` is `user-stated` (the owner's own words),
`agent-inferred` (the default) or `mirrored` (copied from a Claude memory note that is
not the owner's words). `user-stated` wins over `agent-inferred` when entries conflict.

The body is the note plus the why, a few lines. Lifecycle commands append dated,
attributed sections to it: `## Released (…)`, `## Acknowledged (…)`, `## Reply (…)`,
`## Closed (…)`, `## Revoked (…)`, `## Expired (…)`.

**Writes** are atomic: a temp file in the same directory, then a rename. New entries are
linked into place without overwriting, so an id collision retries with a new suffix.
Nothing rewrites another entry's file except a lifecycle command on that entry.

**Credentials are rejected before anything is written** (exit 2). The check covers the
kind, scope, title, body, release, holder, target, blocks and until fields, and the text
of a reply, revoke reason or note from `release`, `ack` or `close`. Four patterns:
provider-style tokens (`ghp_`, `github_pat_`, `sk-`, `gsk_`, `hf_` prefixes), PEM
private-key headers, URLs with an embedded `user:password@`, and `Bearer` tokens.
The error names the field, never the value. Point to where a secret lives instead of
writing it.

### 4.1 Lifecycle

| Command | Applies to | Result |
|---|---|---|
| `lb release <id> [--note]` | hold | status `released`; the note is appended |
| `lb ack <id> [--note <text>]` | handoff | status `done`; a nonblank note appends an `Acknowledged` section |
| `lb reply <id> --body` | request | appends a `Reply` section; stays active |
| `lb close <id> [--note <text>]` | request | status `done`; a nonblank note appends a `Closed` section |
| `lb revoke <id> --reason` | any | status `revoked`; the reason is appended |
| `lb supersede <old> --by <new>` | any | old becomes `superseded`; new, which must be active, gains `supersedes: [old]` |
| `lb revise <id> …` | any | wording, scope or kind fields change in place; the id stays |
| Bosun expiry | any | status `expired` once `until` has passed |
| `lb purge <id>…` / `lb purge --closed [--days <n>]` | any status | the entry is deleted (see Purge) |

Each applies only to an active entry; otherwise it exits 5. Purge is the exception.


**Revise.** `lb revise` changes the title, body, scope, `until`, `release`, `blocks`,
`holder` or `to` of an active entry. It needs at least one of these (exit 1 otherwise).
Omitted fields stay as they were. An empty body or block list clears that field; an empty
title or a missing required field is invalid. It keeps the id, kind, origin, author,
creation time and supersedes links. It refuses `--kind`, `--origin` and
`--status`. Merges and genuine replacements use supersede instead.

Each revision appends `{ts, harness, session, before}` to `revisions/<id>.jsonl`, where
`before` holds the previous mutable fields. The entry is then rewritten; a scope move
writes the new file before removing the old one. A body-free `revised` event goes to the
log with the history record's byte offset and the changed fields. `lb review` reads the
history; `brief` and `delta` never do.

**Locking.** Revisions, lifecycle changes, supersede, expiry, purge, `lb project add`,
project rename and project removal share one store-wide lock, the directory
`state/revision.lock`, with an `owner.json` holding its acquisition time. A waiter
recovers a lock older than ten seconds and gives up after fifteen seconds without
changing anything. Process liveness is not used, because sandboxed agents may live in
another PID namespace. Creating an entry takes no lock, so a busy lock never stops an
agent adding one. Ordinary reads never lock.

**Superseded chains.** `lb show` on a superseded entry prints the successors and, if the
live replacement is further along the chain, `Current: <id>`. Current means live at the
caller's context clock, not merely stored as active. A direct or multihop chain ending
at a lapsed entry has `current: null` and a `chainEnd` with status `lapsed`; show prints
`Current: none — chain ends at <id> (lapsed)`. Other chains ending without a live entry
also say so. `lb delta` and `lb review` suffix superseded lines with ` → <current id>`,
falling back to the direct successor when there is no current replacement. The chain is
resolved at read time from the `supersedes` links across all scopes, cycle-safe, and
never stored; neither is the display-only `lapsed` status. JSON output for superseded
entries gains `supersededBy`; `show` also has `current` and `chainEnd`.

**Purge.** Closed entries are history, and history turns into noise: an entry about a
tool that no longer exists, or a closed entry that turns up in a search, only costs the
next agent attention. `lb purge <id>…` deletes entries for good, whatever their status;
`lb purge --closed` deletes every entry closed more than 30 days ago (`--days` changes
that; it counts from the entry's last change). The entry file and its
`revisions/<id>.jsonl` go, other entries' `supersedes` lists drop the id, and the log
gains one body-free `purged` line, so the deletion itself stays on record. The store's
git history still holds the text; nothing reads it. An id that an active entry still
cites in its title or body is refused by `lb purge <id>` (exit 5: revise the citing entry
first) and kept by `--closed`, which names it. `--dry-run` lists what would go. Purge
runs on the owner's word: Bosun and unattended runners may not purge (exit 6), so the
agents that write freely still never delete.

### 4.2 Who may change what

| Actor | Restriction |
|---|---|
| Unattended runner (`helmraiser`) | Cannot purge, remove projects or rename projects (exit 6). Cannot create a hold or grant (exit 6). Cannot release, revoke, supersede or revise a hold or grant. May revoke, supersede or revise another entry only if its own session wrote it. May write handoffs and requests, ack, reply and close. |
| External author (`external`) | A tool writing for an outside person, such as a job that turns web-form submissions into requests. May create requests and nothing else: no other kind, no lifecycle action, no purge or project change (exit 6). Its origin can never be `user-stated` (exit 6), so an outsider's words never win a conflict. Use a stable `--session` key (for example `site:<project>#<n>`) so `lb list --harness external --session <key>` finds what it already wrote. |
| Bosun | Cannot revoke a `user-stated` entry (exit 6) unless an apply run cites an active Bosun request whose decisions name the entry and whose logged owner reply followed the last revision. It may revise or supersede one while preserving the owner's meaning, or flag it in its report. Cannot purge, remove projects or rename projects (exit 6). |
| Everyone else | None beyond the entry's own state (section 4.1). |

Supersede judges permission on the old entry only. The replacement must be active; its
author, session and kind are not judged, so a worker may retire its own entry into one
another session wrote.

Only `lb bosun --apply-replies` qualifies for the Bosun revoke exception. The
acting session must match `apply-<YYYYMMDDTHHMMSSZ>-<8 hex>`, optionally followed
by `-finish`. The `--reason` must contain the full, exact request id as a token,
not an abbreviation. The request must be active and authored by `bosun`, and its
decisions text must contain the revoked entry's full id.
An attributed reply from `claude-code`, `pi`, `funkyoctopus` or `user` must have
a matching request `updated` event with the same timestamp, harness and session.
No `revised` event for that request may follow that update in the log. Quoted,
fenced or unlogged headings do not supply evidence. The check does not interpret
the answer. Store attribution is an audit trail, not cryptographic authentication.

Actor permissions are implemented in [`src/policy.ts`](../src/policy.ts).
Unattended workers run without a person to check a hold or grant, so they do not place
them. An interactive session or the owner does.

Changes to existing stored entries go through `changeStore` in [`src/change.ts`](../src/change.ts).
New entries are created in the same module without taking the lock.

## 5. Store

A central store outside every project repository, versioned as its own private git
repository. In-repo files were rejected because holds and grants are live state (a hold
placed in one checkout would not reach another worktree until merged), because client
repositories should not carry coordination notes, and because many parallel sessions
committing notes would flood every repository's history.

The store location is `~/.leeboard`, or `$LEEBOARD_HOME`.

```
~/.leeboard/
  global/entries/<id>.md
  machine/entries/<id>.md
  projects/<name>/
    project.md                  registry: paths, git remotes
    entries/<id>.md
  log.jsonl                     append-only change log
  revisions/<id>.jsonl          previous versions; created on first revision
  state/                        local, git-ignored (see below)
  .gitignore                    contains `state/`
```

`lb init` creates the directories, an empty `log.jsonl` and the `.gitignore`. It is safe
to repeat and never overwrites. It does not run `git init`: making the store a private
repository with a remote is the owner's step (README).

**`log.jsonl`** is append-only: one JSON object per line, each under 4 KB, with no
bodies: `{ts, id, kind, scope, event, status, harness, session}` plus, for a revision, the
history offset and changed fields.
`event` is `created`, `updated`, `status`, `revised` or `purged`.
The log drives `lb delta`, `lb review` and Bosun's idle-day check. A corrupt line is
skipped without hiding later ones.

**`state/`** holds what is local to one computer and never committed: per-session cursors
(`state/cursors/<session>.json`, a byte offset into the log), the owner's review cursor
(`state/review.json`), the usage log (`state/usage.jsonl`), the revision lock, and Bosun's
run records and watermarks (`state/bosun/`).

## 6. Project resolution

A command resolves its working directory to at most one registered project, which
decides the project scope it reads and the default scope it writes.

1. Find the git repository containing the directory and its main checkout, using
   `git rev-parse --git-common-dir`, so every worktree of a repository resolves to the
   same project.
2. If the main checkout equals a registered path, that project wins.
3. Otherwise the longest registered path that contains the directory or the main
   checkout wins. A registered folder of repositories and notes therefore covers
   everything under it.
4. Otherwise, if any project has registered remotes, the repository's `origin` is
   normalised (scheme, credentials and `.git` stripped, lowercased) and compared with
   them.
5. Outside git, only the longest registered path containing the directory counts.

No match means only `global` and `machine` apply. Unknown repositories are never
registered automatically: the brief says the repository is unregistered and prints the
`lb project add` command.

`lb project add <name> --path <dir> [--remote url]…` registers a project or
adds paths and remotes to an existing one (`--path` is required every time).
`lb project rename <old> <new> [--path <dir>]` renames the project folder, rewrites `scope: project:<old>` and
`to: project:<old>` on every entry whatever its status, and makes `--path` the first
path. Ids, bodies and timestamps do not change. It is safe to run again after an
interruption. Bosun and Helmraiser may not run rename (exit 6, before any writes).
`lb project remove <name>` deletes the project folder from the registry; it
is refused while any entry, of any status, is scoped to the project or an active entry is
addressed to it, so purge or move those first. With `--path <dir>`… it drops only those
paths and keeps at least one. Like purge, it is the owner's call: Bosun and Helmraiser
may not run it.

## 7. CLI

Internally, command entry points follow `<name>Command(ctx, [positionals,] flags)` and
return their finished `RunResult` (exit code, stdout and stderr), with `json` in the
required flags object. Read-only entry views take `ReadCtx`; commands needing no
identity (`init`, `usage`) take `home`. A lazy context thunk is used only where flags
or arguments must be validated before identity (`add`, `revise`, `purge`, project
rename/remove, and Bosun's LLM-pass flags). The project context also carries `home` so
add/list remain identity-free; Bosun carries the startup environment and cwd for its LLM passes. `src/run.ts` retains
option parsing, shared usage text, identity and clock context, routing, help/version,
and thrown-error mapping. Entry writes and `init` live in `src/commands/write.ts`;
creation and revision share one flag-to-field mapping, and creation aliases use the
same create command with their kind. Write, project, guard and hooks command modules
load only on their own routes, not on the brief/delta/check hot path. Bosun's command
loads its full-pass and owner-review modules lazily, only for `--full` and `--review`
respectively, keeping runner code off that path.
`src/result.ts` supplies `RunResult`, `result(code, stdout)`, `ok(stdout)` and
`jsonLine(data)`. Shared `usageError(message)` in `src/errors.ts` constructs usage
errors. Purge's command and help description live in `src/commands/purge.ts`;
`src/purge.ts` owns the store operation.
`reviewDetails` returns successor-enriched data; brief's digest keeps using lightweight `review()`.
Delta only builds a successor index when included superseded items need it.

Every command accepts `--json`. Identity comes from flags or environment:
`--harness` / `LEEBOARD_HARNESS`, `--session` / `LEEBOARD_SESSION`, and `--origin`
(`user-stated`, `agent-inferred` by default, `mirrored`). A session id may be up to 128
characters. With no harness or session from either, Leeboard takes the session id the
harness sets for its agents: `CLAUDE_CODE_SESSION_ID` as `claude-code`, `PI_SESSION_ID`
as `pi`. It also fills the session when only that matching harness was given, and guesses
nothing when both variables are set. `--cwd <dir>` overrides the working directory.

`--version` / `-v` prints the installed package version and exits successfully without
requiring a command. It takes precedence over a supplied command and remains plain text
with `--json`. If `--help` is also supplied, help takes precedence.

```
lb --version, -v                 installed package version
lb init
lb brief   [--cwd]               session-start orientation
lb delta   [--cwd]               entries changed since this session's cursor
lb check   --blocks <tag> [--cwd]  exit 3 for a blocking hold or scan error
lb guard   <tag> [--cwd <dir>] -- <command> [args…]
                                run a command only if its tag is clear
lb hooks   install|remove [--cwd <dir>]
                                manage Leeboard's Git pre-push hook
lb review  [--mark-seen] [--json] owner digest of changes; marks it seen only on request
lb usage   [--since <ISO date>] [--json]
                                observed brief, check, show and search usage

lb add <rule|reference|grant|hold|handoff|request> --title <t> [--body <text>|-] [--scope <s>]
lb hold    --title <t> --release <text> [--blocks a,b] [--until <date>]
lb grant   --title <t> --holder <who>
lb handoff --title <t> --to <target> [--body <text>|-]
lb request --title <t> --to <target> [--body <text>|-]
lb release <id> [--note]
lb ack <id> [--note <text>]
lb close <id> [--note <text>]
lb reply <id> --body <text>|-     lb revoke <id> --reason <text>
lb revise <id> [--title] [--body] [--scope] [--until] [--release] [--blocks] [--holder] [--to]
lb supersede <old-id> --by <new-id>

lb show <id>
lb list [--kind] [--scope] [--status|--all] [--session] [--harness]
lb search <text> [--all]
lb purge <id>... [--dry-run]     lb purge --closed [--days <n>] [--dry-run]

lb project add|rename|remove|list
lb bosun [--quick] [--dry-run]
lb bosun --full --runner <pi|claude|codex> --model <id> [--thinking <level>]
         [--memory-root <dir>] [--timeout <minutes>] [--if-changed]
lb bosun --review --runner <pi|claude|codex> --model <id> [--thinking <level>]
         --decisions-to <target> [--timeout <minutes>] [--json]
```

`--body -` reads the body from standard input. A new entry's scope defaults to the
resolved project, else `global`. `lb search` is a case-insensitive substring match over
titles and bodies, across all scopes. `lb list` and `lb search` show active entries only;
`--all` adds closed and lapsed ones. Active views exclude lapsed entries;
`lb list --status lapsed` selects exactly those entries. `lb show` reports `lapsed` in
both text and JSON. These reads never expire entries or write the change log;
successful `show` and `search` calls can append usage records (§11).
A list filtered by author (`--session`, `--harness`) shows every status unless
`--status` is given, since it answers "what did this run write".

**Exit codes.** 0 success, 1 usage error, 2 credential rejected, 3 `check` or `guard`
blocked, 4 unknown or ambiguous id, 5 disallowed transition, 6 not permitted. When the
check clears, `guard` uses the child and launch statuses below.

### 7.1 `lb check`, `lb guard` and `lb hooks`

`lb check --blocks <tag>` reads only hold-prefixed files in the scopes covering the
directory (global, machine and the current project, when registered). It exits 3 and
prints one line per active hold whose `blocks` include the tag. Tags are free strings;
`push`, `merge` and `deploy` are the convention, and a runner may use its own, such as
`helmraiser-run`.

An unreadable file whose name begins `hold-` in those scopes blocks every tag with exit 3
and is named in the output: fix or remove the file. Unreadable non-hold files do not
block. With `--json` the output is always an array: blocking holds first, then one
synthetic hold per unreadable file, with `id`, `kind: "hold"`, a `title` that names the
path and the parse error, `release: "fix or remove this file"` and `unreadable: true`.

A missing in-scope `entries` directory (`ENOENT`) is treated as empty. Any other
failure to read an in-scope `entries` directory blocks every tag with exit 3.
Plain `check` output names the directory path and filesystem error. JSON appends
`{ kind: "unreadable-directory", path, scope, error }` records after the holds and
unreadable-file records. Directory records have no `id`. Ordinary `lb list` scans
stay tolerant and skip directories they cannot read.

A `--cwd` that is empty or does not name an existing directory exits 1 in `lb check`
and `lb guard`, because it cannot select a project's holds.

`check` needs no identity. It records a usage line (section 11).

`lb guard <tag> [--cwd <dir>] -- <command> [args…]` applies the same check before
starting the command. The `--` is required; the executable and all its arguments
follow it. `--cwd` selects where to look up holds, not where the command runs. If blocked,
`guard` exits 3 without starting the command and prints a refusal followed by the
plain `check` output, all on stderr. If a directory scan failed, the refusal
header reports that failure rather than claiming an active hold blocked the tag.
Otherwise, when the check clears, `guard` runs the command directly (no shell)
in the invocation directory with inherited stdin, stdout and stderr. It
returns the command's status, `128 + signal number` if it dies by signal, or 127
with an `lb:` diagnostic if it cannot start. Guard needs no identity but records the
caller's identity like `check`, with `guard: true` and no command or arguments.

`lb hooks install [--cwd <dir>]` writes an executable `pre-push` hook using Git's
effective hooks directory (`core.hooksPath` if set). The hook resolves the pushing
checkout's top level at runtime so linked worktrees and repositories can share it.
It refuses the push if that lookup fails; otherwise it returns the exit status of
`lb check --blocks push --cwd <top level>`. If `lb` is not on `PATH`, it warns on
stderr and allows the push. Reinstalling
replaces only Leeboard's marked hook. If there is another hook, add
`lb check --blocks push || exit $?` to it instead. `lb hooks remove [--cwd <dir>]`
removes only a marked Leeboard hook. Both operations require a Git working tree.

### 7.2 `lb delta` and `lb review`

`lb delta` prints entries changed since this session's cursor that apply to the directory:
scopes in play, or handoffs and requests addressed to the project, session or harness. It
skips the session's own changes and keeps the latest event per entry. It needs a session
id; the first call with a new id sets the cursor to the end of the log and prints
nothing. With nothing new it prints nothing.

`lb review` is the owner's view: everything new, changed or closed across the whole store
since the owner last marked the digest as seen, with who created it (new entries) or who
made the latest change (changed and closed ones), its origin, and what a revision
changed. In either text or JSON, the command moves the owner's cursor only with
`--mark-seen`. The nightly review (§10.5) uses the same cursor. Its generated decisions
request events go to the inbox, not to the digest; owner replies and agent closures
remain visible in `lb review`.

Purged entries do not appear in `lb delta` or `lb review`; look for their body-free
`purged` records in `log.jsonl`.

## 8. Delivery to harnesses

Leeboard injects nothing per turn. It loads a small, high-signal index up front and lets
the agent fetch anything else when it judges it useful.

| Moment | What the agent gets | Triggered by |
|---|---|---|
| Session start, after `/clear`, after compaction | The **brief** | An instruction in the shared agent instructions, or a hook |
| Before a guarded action (push, merge, deploy) | The command runs, or the action is refused and the reason is shown | `lb guard <tag> -- <command>`; `lb hooks install` also makes push holds binding when Git runs the hook and `lb` is on `PATH` |
| Before dispatching unattended work | A refusal if the runner's tag is blocked | The runner's own `lb check` gate |
| Whenever the agent judges it useful | Full entry text, search, what changed since its brief | `lb show`, `lb search`, `lb delta` |
| Learning something that passes the admission test | A new entry | The agent, guided by the `memory` skill |

**The brief** names the project (or says none is registered, with the registration
command) and lists active entries as one Markdown line each: holds first (a hold
untouched for seven days is marked), then grants, rules and references, then the inbox
of handoffs and requests addressed to this project, session, harness or `any`. Entry
lines use four-character IDs such as `[abcd]`, falling back to the full ID when the
hash would not resolve uniquely to that entry. The lookup checks filenames, not file
contents, across all store scopes and statuses. `lb brief --json` keeps full IDs.

Then the brief points at `TASKS.md` and `CURRENT_STATE.md` in the repository, with the
date each was last committed and the number of commits since. In sessions of
`claude-code`, `pi`, `funkyoctopus` or `user` it adds one line when the owner has
unreviewed changes. If entry files cannot be parsed it ends with a count and the pointer
`lb bosun --quick`.

To fit the 12,000-character budget, the brief trims only grants, rules and references,
longest section first. Each trimmed section ends with `… N more — lb list`, even when
all its entries were omitted. Holds, inbox items, repo-state lines and the footers are
never trimmed to fit; the brief can exceed the budget when there is nothing left to trim.

A brief with a resolved session id moves that session's `delta` cursor to the end of
the log. A brief with no resolved session id leaves all session cursors alone.
Omitting `--session` is not enough when the environment supplies a session id.

**Hot path.** `brief`, `delta` and `check` make no network call, no LLM call, and run no
subprocess except `git` for project resolution. They should answer well under 200 ms.
There is no daemon.

**Accepted trade-off.** A hold placed after your brief is not pushed to you. Run
pushes, merges and deploys through `lb guard <tag> -- <command>` to enforce holds
at action time. `lb hooks install` makes push holds binding for the repository when
Git runs the hook and `lb` is on `PATH`, even for pushes not run through `guard`.
The Git hook does not guard remote merges. An unattended runner's `lb check` gate
still makes holds binding for its own queue.

## 9. Harness integration

### 9.1 Instructions and skills

The base integration needs no harness code:

- **Shared agent instructions** (`AGENTS.md`, `CLAUDE.md` or equivalent): run `lb brief`
  at session start and after `/clear`, and after compaction only if no brief was
  injected; pass the harness and session id to `lb brief`. Run pushes, merges and
  deploys through `lb guard <tag> -- <command>` and install the pre-push hook where
  pushes should be gated by Git. README has a ready-to-paste section.
- **Skill `memory`** (`skills/memory`): the admission test, which kind to write, scopes,
  and how to release, ack, reply, revoke, supersede and revise.
- **Skill `catchup`** (`skills/catchup`): answers "what next?" from `TASKS.md` and
  `CURRENT_STATE.md`, cross-checked against git history, the inbox and active holds.

### 9.2 Claude Code hooks

Instructions alone are skipped most often at two moments, so Claude Code gets two hooks
(README has the commands):

- A `SessionStart` hook with matcher `compact` runs `lb brief` after every compaction,
  with the session id and directory from the hook's input.
- A `SubagentStart` hook runs `lb brief` as `claude-code` with the directory from the
  hook input. It omits `--session` and clears `LEEBOARD_SESSION` and
  `CLAUDE_CODE_SESSION_ID` for that invocation so inherited identity cannot move the
  parent's `delta` cursor. It injects the output as `additionalContext` and tells the
  sub-agent not to run the brief itself.

### 9.3 Unattended runners

Helmraiser, a sibling project that runs tasks unattended over `pi`, is the one place
where delivery can be deterministic, because the runner, not the agent, decides what the
agent sees. A runner integrates directly:

1. **Gate.** Run `lb check --blocks <tag> --cwd <worktree>` before dispatch. Exit 3 means
   skip the task until the reported cause is resolved. Any other nonzero exit means the
   holds were not checked, so do not dispatch.
2. **Brief.** Run `lb brief --cwd <worktree>` in the runner process and render it into the
   worker's directive, so the worker does not run it again.
3. **Identity.** Set `LEEBOARD_HARNESS=helmraiser` and `LEEBOARD_SESSION=<run id>`. The
   restrictions in section 4.2 apply.
4. **Review.** `lb list --session <run id>` lists the entries a run created.

A runner's own `lb` reads should not carry the worker's session id, so they write no
cursor.

### 9.4 FunkyOctopus

FunkyOctopus, a sibling agent shell, is a thin consumer: it shows the brief, inbox and
review digest by calling the CLI. It owns no memory of its own, and its embedded sessions
get the same instructions as any other.

### 9.5 Claude Code auto-memory

Auto-memory stays on. Bosun's full pass mirrors the memory notes in (section 10.3).
Nothing writes back into Claude's memory directory.

## 10. Bosun, the librarian

Agents write freely; Bosun keeps that safe. It never deletes: every change is a status
change or a revision, logged, with previous versions kept in `revisions/` and the store's
git history. Deleting is the owner's `lb purge` (section 4.1).

### 10.1 Quick pass

`lb bosun` is deterministic, reads the whole store, and uses no LLM. It reports:

- **Expired**: active entries past `until` become `expired`. Nothing else can change a
  lapsed entry, so expiry covers every kind.
- **Dead references**: active references naming an absolute or `~/` path that does not
  exist. A path is checked only if the reference is machine-scoped, or the path is under
  the home directory or a registered project path; paths on other hosts and API routes
  are not "missing".
- **Stale entry references**: an active entry's body cites an id that is superseded,
  revoked or missing. It names the current replacement where one exists. Self-citations,
  ids in the entry's own `supersedes` and naturally ended targets are ignored.
- **Exact duplicates**: same scope and the same title after lowercasing and removing
  punctuation and extra whitespace.
- **Stale holds**: holds untouched for seven days or more.
- **Unreadable files**: path, scope and parse error. Report only; nothing is repaired,
  expired or logged for a failed file.

Only expiry changes the store. `--dry-run` shows what would expire. Other findings are
for the owner, or for the full pass.

The quick pass does not run on its own: active views simply ignore lapsed entries;
list/search all-status views and show display them as `lapsed`. Run the quick pass
from the daily job (`deploy/README.md`) or by hand to persist `expired`.

### 10.2 Full pass

`lb bosun --full --runner <pi|claude|codex> --model <id>` runs an LLM agent as harness
`bosun` (session = the run id), with `bosun/prompt.md` as its instructions plus a context
block. `--thinking <level>` sets reasoning effort (pi: `off`, `minimal`, `low`, `medium`,
`high`, `xhigh`, `max`; claude: `low` to `max`; codex: `none`, `low`, `medium`, `high`,
`xhigh`, with support varying by model). `--timeout <minutes>` defaults to 30;
`--memory-root <dir>` defaults to `~/.claude/projects`. `--full` cannot be combined with
`--quick` or `--dry-run`.

The agent works in the store directory and is instructed to change it only through `lb`.
Pi and Claude are limited to bash and read tools; Codex uses a workspace-write sandbox.
The prompt tells the agent to change only what is defective, to retire only what fails
the admission test, to leave anything it doubts alone and list it, and to end with a
report in fixed sections. In order:

1. **Mirror** new, changed and deleted Claude memory notes (section 10.3).
2. **Consolidate**: merge near-duplicates into one survivor with a `supersedes` link;
   resolve contradictions only when recency and authorship decide cleanly (`user-stated`
   beats `agent-inferred`), otherwise list them for the owner.
3. **Tighten and re-scope**: `lb revise` fixes topic-style titles and misplaced scopes
   in place; entries failing the admission test are revoked (`agent-inferred`,
   `mirrored`) or flagged (`user-stated`).
4. **Budget**: each scope's index (active rules, grants, holds and references) stays
   within 40 lines, folding or retiring the weakest agent-written entries first. A
   `user-stated` entry is never retired for budget.
5. **Report**: Mirrored, Merged, Re-scoped, Tightened, Retired, Contradictions for the
   owner, Left alone with doubt; each line cites ids. The owner sees the changes in
   `lb review`.

Runner specifics:

| Runner | Command | Notes |
|---|---|---|
| `pi` | `pi -p --mode json --no-session --no-context-files --no-skills --no-extensions --tools bash,read` | The prompt is passed as a file |
| `claude` | `claude -p --output-format stream-json --permission-mode bypassPermissions --tools Bash,Read --no-session-persistence` | `ANTHROPIC_API_KEY` is removed so the login is used; `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` stops the run writing memory notes it would mirror next time; the prompt must be under 120,000 bytes |
| `codex` | `codex exec --json --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --sandbox workspace-write -c approval_policy=never -C <store>` | Uses the store as its writable workspace and never prompts for approval. The combined prompt and kickoff must be at most 120,000 bytes. The stream reports token usage, not model, effort or cost. |

Each run writes `state/bosun/<run id>/` with `prompt.md`, `transcript.jsonl`,
`stderr.log`, `report.md` (when the agent produced a final message) and `run.json`
(runner, requested and reported model, usage, cost, wall time, outcome, counts). A run is
*clean* when the process exited 0 without timing out, the stream reported no error, and a
final message exists. An unclean run exits 1. `lb bosun --full --json` prints the run
record, quick report and change counts.

`--if-changed` skips the agent (exit 0, quick pass still runs) unless there has never
been a clean full pass, a memory note is new, changed or deleted, or a session other than
Bosun changed an entry since the last clean pass. This makes an idle day cost nothing.

### 10.3 The Claude memory mirror

Claude Code auto-memory keeps notes under `<memory root>/<encoded-project-dir>/memory/*.md`
(`MEMORY.md` and dotfiles are ignored). Before each full pass Bosun hashes every note
(SHA-256) and compares with a watermark in `state/bosun/mirror.json`. The prompt receives
new and changed notes (capped at 4 KB each), the deleted ones, and the list of revoked
entries so a note that outlived a deliberate revocation does not bring the entry back.

For each note the agent decides: already represented, new entry, update (new entry plus
supersede), skip (fails the admission test), or skip as revoked. An entry written from a
note ends its body with `Source: claude-memory <encoded-dir>/<file>`, takes a scope by
content rather than by where the note was written, and uses origin `user-stated` only when
the note records the owner's own words, otherwise `mirrored`.

The watermark advances only after a clean run, so a failed run's input is offered again.
A memory root that does not exist is an error, not an empty root. The one exception is the
default root while nothing has been mirrored yet: a store used without Claude Code has none.

### 10.4 Trials

`scripts/bosun-trial.mjs` runs `lb bosun --full` for each runner/model against a fresh
copy of a fixture and scores the result with `src/bosun/score.ts`. A fixture directory
holds `store/`, `memory/` and `expected.json`; the scorer checks protected entries,
duplicate merges, decidable and undecidable contradictions, re-scoping, retirements,
flags, tightened titles, stale entry references, mirroring (including deleted notes),
the line budget and the report format, and penalises false retirements and
changes nobody asked for. The script aborts if Bosun writes to the real store.

The shipped fixture is `trials/bosun/` (the script's default `--fixture`): a made-up
store of 80 entries in two invented projects, a mirror watermark, and seven memory notes.
It has a case for every key in `expected.json`, a `global` scope over the line budget,
bystander entries that measure churn, and a dead-path reference that must not be
retired. `trials/bosun/README.md` lists the cases and how to
run a trial; results go to `trials/bosun/results/`, which git ignores. The trial tests
run the fixture through a fake runner, where the ideal changes score 100.

### 10.5 Nightly owner review

`lb bosun --review --runner <pi|claude|codex> --model <id> --decisions-to <target>`
uses the same runners, thinking levels and 30-minute default timeout as the full pass.
The target is required and accepts the same syntax as `lb request --to`. Review cannot
be combined with `--full`, `--quick`, `--dry-run`, `--memory-root` or `--if-changed`.
It does not mirror memory or persist quick-pass expiry.

`bosun/review-prompt.md` receives the peeked owner digest, the “Contradictions for the
owner” and “Left alone with doubt” sections of the report pointed to by `last-clean.json`,
stale holds from a dry quick pass, and the current decisions request with all replies.
The agent must verify the live entries and cite concrete store or filesystem evidence in
`--note`: `lb release`, `lb ack` and `lb close` are the only permitted mutations. Age
and old findings are leads, not proof. The prompt forbids other writes, network access,
and running project code, but is not a permission boundary. The agent does not apply replies.

Each attempt saves the prompt, transcript, stderr, run record and any final report
under `state/bosun/review-<UTC timestamp>-<random hex>/`. A clean runner exit must
produce a valid `## Decisions` section. Leeboard, not the agent, then creates or revises
one global inbox request in place, retaining the original target and all replies. It
keeps the first five questions and notes any overflow; the report keeps the complete
list. `state/bosun/owner-review.json` records the request id and the latest recorded
finish's pre-agent log cutoff, including when a confirmed pending owner reply prevents
revision or closure. If the pointer is missing or stale, Leeboard can recover a unique
active request by its Bosun finish-session attribution, never by title. Under the store
lock, a finish with a cutoff lower than the recorded cutoff skips all request, pointer
and cursor writes. Errors reading the pointer other than a missing file stop the pass.

When a confirmed pending reply freezes the request, the finish still updates the pointer
for ordering. If there are questions to deliver, it leaves the digest cursor unchanged
so the backlog is available to a later review. Explicit `none` acknowledges the backlog
through the cutoff without closing a frozen request; otherwise `none` closes the request,
even with older, consumed replies. When a finish acknowledges the backlog, the owner
cursor advances only to the pre-agent log byte offset and does not move backwards.
Later events, including the agent's actual closures, stay pending. Only request events
from the deterministic `bosun` finish session are excluded from the owner digest; the
inbox and session delivery are unchanged.
A runner or report failure exits 1 without updating the request, pointer or cursor. It
does not roll back lifecycle actions the agent already took. A write failure during the
finish also exits 1 without acknowledging the backlog; writes completed before the
failure are not rolled back. The summary reports logged agent closures, delivered
decisions and the request id (or `none`); `--json` returns the saved run record.

#### Applying the replies between reviews

After a qualifying `lb reply` to the open decisions request is saved and logged,
Leeboard atomically replaces `state/bosun/reply-waiting.json` with the request id and
logged reply timestamp. The marker stays on disk and is rewritten on every qualifying
reply. If signaling fails, `lb` warns on stderr without undoing the reply or changing
its output or exit status. A low-priority systemd user path unit watches for changes
and starts `lb bosun --apply-replies --runner <pi|claude|codex> --model <id>` via
the reply service. With a review model configured, the daily job also runs
`deploy/bosun-replies.sh` directly before owner review. This backstop is independent
of the marker, the path unit and the service's start limit. Its exit code counts
toward the daily status, but failure does not stop review.

To avoid sending the same pending reply to agents concurrently, the service holds a
lock in the user runtime directory while the script runs. With `XDG_RUNTIME_DIR` set,
the backstop takes the same lock without waiting; if it is held, the backstop logs
that it skipped and continues to review. Without a runtime directory, it runs directly.

An idle check reads only `state/bosun/owner-review.json` and, if it names a valid id, that
one global request. It does not recover unpointed requests, scan the store, read
the log, create artifacts, or start a subprocess. It prints `no new reply` (or a
JSON skip record) unless the active managed request has an attributed owner reply
newer than its `lastAppliedReply` watermark. Only `claude-code`, `pi`, `funkyoctopus`
and `user` count. The watermark uses UTC seconds plus a one-based ordinal among
owner replies in that second, so multiple replies in the same second are not lost.
A nightly rewrite of the same request preserves the watermark; a replacement starts fresh.

On the slow path, Leeboard matches reply headings, including consumed ones, to
distinct lifecycle log events. A reply logged before the request's latest revision
is not sent to the agent: the receipt asks the owner to answer again and consumes
that reply. If all pending replies are stale, no agent runs. `bosun/apply-prompt.md`
provides the questions, the new eligible replies and the entries the questions name. The agent acts as `bosun`
through `lb`, citing the full request id in every `--note` or `--reason`. It leaves
ambiguous or unanswered items alone and reports numbered outcomes under
`## Applied` and `## Unclear`. A clear answer to keep an entry counts as applied.
The prompt limits intended behavior, not permissions. Run artifacts are saved
under `state/bosun/apply-<UTC timestamp>-<random hex>/`.

After a clean run, Leeboard rechecks the active request under the store lock and
appends a Bosun-attributed receipt. It closes the request only if the run reports
all displayed questions applied, the questions still match, and there are no
stale or newer replies to address. Structured reports must account for every
question. If both sections say `none`, the receipt instead asks the owner to
rephrase. A bare `Applied.` is accepted only as an unconfirmed report and never
closes the request. Leeboard writes the processed reply watermark last; this
pass does not move the owner digest cursor.

An unclean runner, invalid report or delivery error exits 1 without advancing
the processed watermark. The pointer counts failed attempts against the newest
pending reply. Systemd retries a failed reply service after ten minutes and limits
it to four starts in two hours. After three counted failures, the check skips that
reply with exit 0; the job can alert once on the first capped check. A newer reply
gets a fresh count. Neither agent actions nor store writes completed before an I/O
failure are rolled back.

## 11. Owner review and measurement

**Review.** Nothing waits on review. Interactive briefs carry one line when something is
new since the owner last marked the digest as seen; `lb review` lists it with ids. The
owner replies in plain words ("drop 3, fix 5") and the agent applies it.

**Measurement.** There is no "was this helpful?" prompt. Each record appended to
`state/usage.jsonl` carries `ts` (wall-clock timestamp), `harness`, `session`, `project`
and `cwd` for the caller, plus `ms`: whole monotonic milliseconds from the start of
`run()` to preparing the usage write. Node startup and the guarded child are not included.

| `command` | Other fields |
|---|---|
| `brief` | `entries` shown, `chars` in the rendered text, and `dropped` entry lines trimmed (zero if none). These describe the text brief even in JSON mode. |
| `check` | `tag` and `blocked`; `holds` is present only when blocked and lists the full ids of active blocking holds. Unreadable hold files and directory scan failures can block but contribute no ids (`holds: []` when diagnostics alone block). `lb guard` records a check with `guard: true`. |
| `show` | On success, the resolved entry's full `id` and `kind`. |
| `search` | On success, `hits`, the number of results printed. Search text is never logged. |

The write is best-effort and never changes the command's output or exit code; a record
containing credential-like text is dropped.

`lb usage [--since <ISO date or timestamp>] [--json]` reports all calls at or after the
cutoff (inclusive), or all recorded calls when no cutoff is given:

- Brief: calls, distinct sessions, anonymous calls, sessions by harness, calls by project,
  median and p90 elapsed milliseconds, calls that trimmed entries, and median lines trimmed
  (including zeros).
- Check (including guard): calls, blocked calls, distinct sessions, anonymous calls, calls
  by tag, median and p90 elapsed milliseconds, and the ten holds that blocked the most calls.
  Each hold counts at most once per call.
- Show: calls, distinct sessions, and the ten most-shown entry ids.
- Search: calls and searches with no hits.

Every figure carries its sample size `n`; text marks samples under 10. Session counts
use distinct `(harness, session)` pairs, with `n` counting calls that have a session id.
Rankings sort by descending count, then ascending id, and use each subgroup's count as
`n`. The median averages the middle two values for even samples, and p90 uses nearest
rank (the `ceil(0.9 × n)`th value, counting from one). Legacy records are still counted
as calls, but missing timing and trim fields are excluded from those samples. A legacy
blocked call with no hold ids contributes to the total, not the per-hold counts.
Statistics with no observations are `null` in JSON and `—` in text.

The usage log alone cannot show compliance, because it has no denominator: it counts
sessions that briefed, not sessions that started. Compare it with the harness's own
session records for that.

## 12. Decisions

1. `machine` scope stays separate from `global`.
2. The store's git repository pushes to a private remote.
3. A hold untouched for seven days is flagged.
4. No per-turn injection, no plugin, no extension. Session-start steps are
   instruction-driven and measured, with harness hooks after compaction and at sub-agent
   start. `lb guard` enforces holds at action time, and Git's optional pre-push hook
   enforces push holds without a harness-specific gate.
5. The line budget is 40 index lines per scope. Revisit when a scope passes about 35.
6. Bosun may revise or supersede an owner's entry. It may revoke one only on the
   owner's reply to a Bosun decisions request that cites that entry.
