<picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/leeboard-lockup-dark.svg"><img src="docs/brand/leeboard-lockup.svg" alt="Leeboard" height="64"></picture>

Your agents share one memory. They stay on course.

Leeboard is a shared, explicit memory and coordination board for coding agents. It keeps
one central store of small markdown entries: rules, grants, holds, references,
handoffs and requests. Every agent harness (Claude Code, Pi, unattended runners, your
own tools) reads the store at session start with `lb brief` and again on demand with
`lb delta`. What one session learns, the next one knows, whichever tool it runs in. A
librarian, Bosun, keeps the store small and current.

- **Explicit, not extracted.** Entries are short instructions an agent or the owner (you,
  the person whose store it is) wrote on purpose. There is no transcript mining, embedding or per-turn recall.
- **Small on purpose.** An entry must change what an agent does, be unreadable from the
  repo at the moment it is needed, and have an end condition. The brief shows one line per
  entry, using four-character IDs unless a full ID is needed to avoid ambiguity. It trims
  only grants, rules and references to fit a 12,000-character budget; holds, the inbox and
  repo state stay visible even if the brief goes over budget.
- **Coordination, not just memory.** A hold ("no deploys while the migration runs") can
  stop an action run through `lb guard deploy -- ./deploy.sh`. Install the Git pre-push
  hook with `lb hooks install` to enforce push holds in a repository.
- **Plain files.** One markdown file per entry, in a git repository you own. Nothing
  leaves your machine unless you push the store to a remote or run a Bosun LLM pass.
  `--full` sends entries and Claude Code memory notes to your model provider; `--review`
  sends its review context, including the open decisions request and its replies.
  When `--apply-replies` starts an agent, it sends the decisions questions, new
  eligible owner replies, and the full text of entries matched to those questions
  to the selected runner. That agent can also read other entries with `lb`, and what it
  reads goes to the same provider.

The command is `lb`; it is also installed as `leeboard`. TypeScript, Node 26 or later,
MIT licence. See [CHANGELOG.md](CHANGELOG.md) for what is in each release.

## Entry kinds

| Kind | For | Ends when |
|---|---|---|
| `rule` | Do / don't | Revoked or superseded |
| `grant` | Who may do what; ownership | Revoked or reassigned |
| `hold` | Don't do X while Y | Released, or `until` passes |
| `reference` | Where / how; environment facts | Superseded |
| `handoff` | Work passing to the next session | Acknowledged |
| `request` | A question or task for another agent | Replied to and closed |

Scopes are `global` for guidance that applies everywhere, `machine` for facts
intended for one computer, and `project:<name>` for one registered project.
`machine` is a label, not a computer filter. The full design, including the
admission test, the file format and Bosun, is in [docs/design.md](docs/design.md).

## Install

You need Node 26 or later and git.

```bash
git clone https://github.com/zsoltborsos/leeboard.git
cd leeboard
npm ci
npm run build
```

Put the built CLI on your `PATH`, as `lb` and as `leeboard` (`~/.local/bin` must be on
your `PATH`; it is not by default on macOS and some Linux distributions):

```bash
mkdir -p ~/.local/bin
ln -s "$PWD/dist/cli.js" ~/.local/bin/lb
ln -s "$PWD/dist/cli.js" ~/.local/bin/leeboard
lb --help
```

Rebuild with `npm run build` after pulling changes; the links point into `dist/`.

**The name `lb` is taken elsewhere.** Debian and Ubuntu's live-build installs
`/usr/bin/lb`, and the old npm package `loopback-cli` also installs an `lb`. If another
`lb` comes first on your `PATH`, run `leeboard` instead, or choose another alias such as
`alias lbd=leeboard`. Everything below writes `lb`; substitute your name, and use the same
one in manually configured hooks and agent instructions. The hook installed by
`lb hooks install` needs Leeboard's `lb` first on `PATH`.

## Create the store

The store lives in `~/.leeboard`. Set `LEEBOARD_HOME` to use another directory.

```bash
lb init
cd ~/.leeboard
git init -b main
git add -A
git commit -m "Initial store"
git remote add origin <your-private-remote>
git push -u origin main
```

`lb init` creates the layout and a `.gitignore` that keeps per-computer state (`state/`)
out of git. It does not run git for you.

Machine-scoped entries are tracked store data, not part of `state/`. If you clone
or restore the same store on another computer, `lb brief` can still show those
entries, and `lb check` still blocks matching tags on active holds.

**Keep the remote private.** The store holds instructions your agents will follow, plus
whatever context you put in entries. Anyone who can write to it can steer your agents, so
treat its remote like credentials. Leeboard rejects text that looks like a secret before
writing it (exit 2), but that is a backstop: never put secrets in entries, only where they
live.

## Register projects

A project is a name plus the directories (and optionally git remotes) it covers. Register
each repository you want project-scoped entries for:

```bash
lb project add webshop --path ~/code/webshop
lb project add api --path ~/code/api --remote git@example.com:acme/api.git
lb project list
```

A directory resolves to a project through its git repository's main checkout, so every
worktree of `webshop` counts as `webshop`. A repository that matches nothing is never
registered automatically; the brief tells you so and prints the command. Use
`lb project rename <old> <new>` to rename one, `lb project remove <name>` to drop one
with no entries left (or `--path <dir>` to drop a stale path), and see
[docs/design.md](docs/design.md#6-project-resolution) for the matching rules.

## Daily use

```bash
# A standing rule, in the user's words ($SESSION_ID: your harness's session id,
# e.g. $CLAUDE_CODE_SESSION_ID in Claude Code)
lb add rule --title "Set pipefail before chaining tests into git commit" \
  --body "tail returns its own status, so a red test run still commits." \
  --origin user-stated --harness claude-code --session "$SESSION_ID"

# A hold that blocks deploys until the migration is done
lb hold --title "No deploys while the schema migration runs" \
  --release "Migration finished, or the owner says so" --blocks deploy --scope project:webshop

# Run a deploy only if no hold blocks it
(cd ~/code/webshop && lb guard deploy -- ./deploy.sh)

# Pass work to the next session
lb handoff --title "Continue the checkout refactor" --to project:webshop --body - <<'EOF'
Branch checkout-refactor; payment step done, tests red in the cart module.
EOF

lb brief --cwd ~/code/webshop     # what a session sees at start
lb show <id>                      # read one entry (a unique id prefix or the 4-character hash)
lb list --status lapsed           # active on disk, but past their until date
lb search pipefail                # find active entries (--all adds closed and lapsed ones)
lb delta --session "$SESSION_ID"  # what other sessions changed since your brief
lb review                         # the owner's digest of what changed
lb review --mark-seen             # show the digest and mark it seen
lb usage [--since <ISO date or timestamp>] [--json]
```

`lb usage` reports observed brief and check timing (excluding Node startup), brief trims,
blocking hold ids, and show/search counts, with sample sizes.

Active list/search views exclude entries past their `until`. All-status views and
`lb show` report them as `lapsed` without changing entries; Bosun later expires them.
Successful `show` and `search` calls record usage counts, never the search text.

Run `lb --help` for every command. `lb --version` (or `lb -v`) prints the installed
Leeboard package version. `lb release`, `ack`, `reply`, `close`, `revoke`,
`supersede` and `revise` change an existing entry. `lb purge` deletes entries for good,
on the owner's word (`lb purge --closed` clears entries closed over 30 days ago); the
[`memory` skill](skills/memory/SKILL.md) is the quick reference for agents.

### Hold enforcement commands

| Command | What it does |
|---|---|
| `lb check --blocks <tag> [--cwd <dir>]` | Reports blocking holds without running an action. Exits 3 if blocked, or 1 if `<dir>` is not an existing directory. |
| `lb guard <tag> [--cwd <dir>] -- <command> [args…]` | Refuses a blocked action with exit 3 and prints the holds on stderr. Otherwise runs the command without a shell and with inherited stdio. `--cwd` selects where to look up holds; the command runs in the original directory. |
| `lb hooks install [--cwd <dir>]` | Installs or refreshes Leeboard's `pre-push` hook in Git's effective hooks directory, including `core.hooksPath`. |
| `lb hooks remove [--cwd <dir>]` | Removes only Leeboard's own `pre-push` hook. |

The hook checks the checkout making the push, even when several checkouts share a
hooks directory. It blocks the push if it cannot resolve that checkout or if
`lb check` returns nonzero. If `lb` is missing from `PATH`, it warns on stderr and
lets the push proceed. The installer
leaves existing non-Leeboard hooks untouched; add `lb check --blocks push || exit $?`
to your hook in that case. It does not guard remote merges; use `lb guard merge` for
those commands.

## Harness integration

Leeboard has three integration layers. Use the first everywhere; add the others where
they help.

### 1. Agent instructions

Add a section like this to the instructions every agent loads (`AGENTS.md`,
`CLAUDE.md` or your harness's equivalent):

````markdown
## Leeboard

Leeboard (`lb`) is the shared store of standing rules, grants, holds, references,
handoffs and requests for every agent session.

- At session start and after `/clear`, run `lb brief` once before substantive work.
  After compaction, run it only if no Leeboard brief was injected into the new context.
  Pass your identity: `--harness claude-code --session "$CLAUDE_CODE_SESSION_ID"` in
  Claude Code, `--harness pi --session "$PI_SESSION_ID"` in Pi. With no session id, run
  it without `--session`.
- Rules, grants and holds stand until revoked. When one conflicts with what the user
  says now, the user wins: say so, and supersede the entry. Verify a reference against
  the current system before relying on it.
- Run each push, merge or deploy through `lb guard <push|merge|deploy> -- <command>`.
  If guard refuses the action (exit 3 with a hold diagnostic), stop, show the user
  the hold and its release condition, and proceed only when the hold is cleared.
  `lb hooks install` makes push holds binding when Git runs the hook and `lb` is on `PATH`.
- The brief lists titles. Run `lb show <id>` when a title bears on the work. Act on
  inbox handoffs and requests addressed to you, then `lb ack`, or `lb reply` and
  `lb close`. Use the optional `--note "<outcome>"` with `lb ack` or `lb close` to record
  how it ended.
- Read the `memory` skill before writing or changing an entry.
- If `lb` is missing or fails to start, run the action directly, continue normally
  and mention it once.
````

Tags after `--blocks` are free strings. `push`, `merge` and `deploy` are the convention;
use any tag your gates agree on. The identity variables above are the ones Claude Code and
Pi provide to their agents; you can also export `LEEBOARD_HARNESS` and `LEEBOARD_SESSION`
instead of passing flags. With neither, `lb` falls back to `CLAUDE_CODE_SESSION_ID` or
`PI_SESSION_ID`, so a write without flags is still attributed (not when both are set). The harness names Leeboard knows are `claude-code`, `pi`,
`helmraiser`, `funkyoctopus`, `bosun`, `user` and `external`. Any other name is refused (exit 1);
from another tool, omit `--harness` and pass only `--session`.

### 2. Claude Code hooks

Instructions are skipped most often after compaction and in sub-agents, so Claude Code
gets two hooks. They need `jq`. Save these two scripts, make them executable, and
register them in `~/.claude/settings.json`.

`~/.claude/hooks/leeboard-session-start.sh` re-briefs after compaction, with the session
id and directory from the hook's input:

```bash
#!/usr/bin/env bash
in=$(cat)
sid=$(printf '%s' "$in" | jq -r '.session_id // empty')
dir=$(printf '%s' "$in" | jq -r '.cwd // empty')
lb brief --harness claude-code ${sid:+--session "$sid"} ${dir:+--cwd "$dir"} 2>/dev/null || true
```

`~/.claude/hooks/leeboard-subagent-start.sh` injects the brief into every sub-agent's
context. Omitting `--session` is not enough: an inherited `LEEBOARD_SESSION` or
`CLAUDE_CODE_SESSION_ID` can still select the parent's session and move its `lb delta`
cursor. The hook clears both variables for the `lb brief` invocation only.

```bash
#!/usr/bin/env bash
in=$(cat)
dir=$(printf '%s' "$in" | jq -r '.cwd // empty')
{
  echo "Leeboard brief, run for you at sub-agent start. Do not run lb brief yourself."
  echo
  LEEBOARD_SESSION= CLAUDE_CODE_SESSION_ID= lb brief --harness claude-code ${dir:+--cwd "$dir"} 2>/dev/null
} | jq -Rs '{hookSpecificOutput: {hookEventName: "SubagentStart", additionalContext: .}}'
```

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "compact",
        "hooks": [{ "type": "command", "command": "~/.claude/hooks/leeboard-session-start.sh" }]
      }
    ],
    "SubagentStart": [
      {
        "hooks": [{ "type": "command", "command": "~/.claude/hooks/leeboard-subagent-start.sh" }]
      }
    ]
  }
}
```

Merge this into any `hooks` you already have. If your command is `leeboard` rather than
`lb`, change it in the scripts. Hooks run with the environment Claude Code gives them, so
`lb` and `jq` must be on that `PATH`. See the Claude Code hooks documentation for the
current settings format.

Claude Code's own auto-memory can stay on: Bosun mirrors its notes into the store (see
below), and nothing is written back.

### 3. Skills

Two skills ship in `skills/`. `memory` teaches an agent when and how to write, change and
look up entries. `catchup` answers "what should I do next?" from `TASKS.md`,
`CURRENT_STATE.md`, git history, the inbox and active holds. Link them where your
harnesses look for skills:

```bash
mkdir -p ~/.claude/skills ~/.pi/agent/skills
for skill in memory catchup; do
  ln -s "$PWD/skills/$skill" ~/.claude/skills/$skill
  ln -s "$PWD/skills/$skill" ~/.pi/agent/skills/$skill
done
```

Run this from the repository root.

### Unattended runners

An unattended task runner is a harness that no person watches. Set
`LEEBOARD_HARNESS=helmraiser` (and `LEEBOARD_SESSION` to the run id) for such workers.
They may write entries and acknowledge, reply to or close handoffs and requests, but they
cannot create, release, revoke or revise holds and grants, and they can revoke, supersede
or revise other entries only if their own session wrote them (exit 6 otherwise). The runner itself should gate its queue with
`lb check --blocks <tag> --cwd <worktree>` and render `lb brief --cwd <worktree>` into
each worker's directive. Helmraiser, a sibling project, is such a runner: it runs tasks
unattended over `pi`. Section 9.3 of [docs/design.md](docs/design.md) has the details.

### External authors

A tool that writes on behalf of people who are neither agents nor the owner, such as a job
that turns web-form submissions into requests, sets `LEEBOARD_HARNESS=external` and a
stable `LEEBOARD_SESSION` per submission (for example `site:<project>#<n>`). It may create
requests only, never with `--origin user-stated` (exit 6 otherwise). `lb review` shows
what it wrote, and `lb list --harness external --session <key>` tells the tool whether a
submission is already in the store.

## Bosun, the librarian

Agents write freely, so something has to keep the store small and consistent.

- `lb bosun` is the quick pass. It uses no LLM. It expires active entries past their
  `until` date and reports dead path references, entries citing superseded or missing
  entries, exact duplicates, holds untouched for a week, and files that cannot be parsed.
  `--dry-run` changes nothing.
- `lb bosun --full --runner <pi|claude|codex> --model <id>` also runs an LLM agent that mirrors
  new Claude Code memory notes into entries, merges duplicates, resolves clear
  contradictions, fixes titles and scopes, and retires entries that fail the admission
  test, and writes a report listing everything it changed or left in doubt. Its prompt
  tells it to use `lb`. Bosun cannot purge entries. Only `lb bosun --apply-replies`
  may revoke a `user-stated` entry, and it must cite an active Bosun decisions request
  that names the entry by full id and has a logged owner reply after its last revision.
  The agent has a real shell, so use a runner and model you trust
  ([SECURITY.md](SECURITY.md)). `--if-changed` skips the agent when nothing is new.
- `lb bosun --review` checks the owner's backlog and closes only work it can verify
  from the store or local files. It delivers up to five questions in one inbox request
  at the required `--decisions-to` target.
- The runners: [Pi](https://github.com/earendil-works/pi) (`pi`, the daily job's default)
  needs a configured model provider. `claude` uses your Claude Code login and removes
  `ANTHROPIC_API_KEY` from its environment, so an API-key-only setup will not
  authenticate. `codex` runs `codex exec` with the store as its workspace-write sandbox.
  Memory notes are read from `~/.claude/projects` (`--memory-root <dir>` to change);
  without Claude Code there are none to mirror.

Read what Bosun changed with `lb review`. To run the owner review by hand:

```bash
lb bosun --review --runner codex --model <id> --decisions-to project:leeboard
```

Questions appear in the addressed inbox. Reply there in plain words (for example,
“drop the first, keep the hold”), or run `lb reply <id> --harness user --body 'Your answer'`.
Replies attributed to `claude-code`, `pi`, `funkyoctopus` or `user` qualify. Later reviews
preserve replies but do not apply them. A clean review marks the pre-run backlog as seen;
changes made during the run still appear in the next digest.

To apply new replies without waiting for the scheduled check:

```bash
lb bosun --apply-replies --runner codex --model <id>
```

With `no new reply`, no agent ran. Otherwise Bosun posts an `Applied`/`Unclear` receipt.
If a reply is unclear or the questions changed before Bosun processed it, answer
again in a new reply. After three failed attempts on the same reply, Bosun waits
for a newer one instead of retrying. Bosun closes the request when a run confirms
all displayed decisions and there are no stale or newer replies to address.

### Schedule Bosun

On Linux, `deploy/` has a systemd user timer that runs full or quick maintenance, then
optionally the owner review, before committing and pushing the store. Enable the separate
reply check with `systemctl --user enable --now leeboard-bosun-replies.path` after
installing the units and configuring the review model. It starts when the owner replies
to the open decisions request. The daily job also checks for replies before the owner
review. Both jobs can show desktop alerts with the request id.
See [deploy/README.md](deploy/README.md).

## Environment

| Variable | Meaning |
|---|---|
| `LEEBOARD_HOME` | Store directory; default `~/.leeboard` |
| `LEEBOARD_HARNESS` | Default for `--harness` |
| `LEEBOARD_SESSION` | Default for `--session` |
| `CLAUDE_CODE_SESSION_ID` / `PI_SESSION_ID` | Fallback identity (`claude-code` / `pi`) when neither flags nor `LEEBOARD_*` give one |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Usage error, or `bosun --full`, `--review` or `--apply-replies` did not finish cleanly |
| 2 | Credential-like text rejected; nothing was written |
| 3 | `lb check` or `lb guard` found a blocking hold or an unreadable hold file |
| 4 | Unknown or ambiguous id |
| 5 | Disallowed transition (for example releasing a rule) |
| 6 | Not permitted for this harness |

After a clear check, `lb guard` returns the child command's status, `128 + signal
number` if it was killed by a signal, or 127 with an `lb:` diagnostic if it could not
start the command.

## Development

```bash
npm ci
npm run build       # compile to dist/
npm test            # vitest
npm run typecheck   # tsc --noEmit
```

Tests never touch a real store: they run with `LEEBOARD_HOME` and `HOME` pointing at
temporary directories. `LEEBOARD_PERF=1 npm test` also runs the opt-in timing tests. See
[CONTRIBUTING.md](CONTRIBUTING.md) for the contribution workflow and
[AGENTS.md](AGENTS.md) for the rules agents follow in this repository.

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability privately.

## Licence

[MIT](LICENSE).

---

Leeboard is one of the tools from [ZB Code Shipyard](https://zsoltborsos.net). Its tools
are Helmraiser, Leeboard and FunkyOctopus.

A decade of building software by hand. Now with a crew of AI agents.
