# Scheduled Bosun jobs

Linux only: a systemd user timer runs daily maintenance, and a separate path unit starts
reply checks. The daily job commits and pushes the store. A successful nightly review
marks the preceding changes as seen in `lb review`; afterward, see the [saved Bosun reports](#logs)
and the store's git history for those changes.

The daily job runs at 06:30, with a random delay of up to 10 minutes. `Persistent=true`
makes it run a missed pass at the next opportunity, for example after the computer was off.
When the owner uses `lb reply` on the open Bosun decisions request, Leeboard logs the reply,
then atomically replaces `state/bosun/reply-waiting.json` in the store. The path unit watches
for changes to this file, which stays on disk. A marker failure warns without undoing the reply.

## What it runs

`deploy/bosun-daily.sh`, from this checkout's `dist/`:

1. With a model configured (below), `lb bosun --full --if-changed --runner <runner>
   --model <model> [--thinking <level>] --timeout 30`. The LLM pass runs only when a
   Claude Code memory note is new, changed or deleted, or another session changed an
   entry since the last clean pass; otherwise only the deterministic quick pass runs.
2. With no full-pass model configured, `lb bosun`: deterministic quick maintenance
   that expires lapsed entries and reports problems without an LLM.
3. With a review model configured, the daily job runs `deploy/bosun-replies.sh`
   directly before review. This catches missed markers even if the path unit is off
   or the reply service has reached its start limit. The backstop consumes none of
   the four allowed starts. The checks share a lock in `$XDG_RUNTIME_DIR`: the service
   waits for it, while the backstop skips successfully if the lock is held (and runs
   directly if `$XDG_RUNTIME_DIR` is unset). The backstop logs to the daily journal
   via stderr. If it fails, review still runs and the script's exit code counts
   toward the daily status.
4. `lb bosun --review --json --timeout 30` then uses the configured review runner,
   model, optional thinking level and required decisions target. It runs even
   when maintenance or reply application failed. Review JSON goes to the journal on
   stdout. A successful review that changed the decisions request can send a best-effort
   desktop alert with the request id, not the questions.
5. In the store (`$LEEBOARD_HOME`, default `~/.leeboard`): `git add -A`, and if anything
   changed, a commit named `Daily Bosun pass <date>` and `git push`. This happens even
   after a failed pass, because the store is the record. The script then exits with the
   first nonzero pass status, or 0 if all passes succeeded.

The daily service allows 105 minutes: up to 30 minutes each for full maintenance, reply
application and review, plus 15 minutes for startup, notification, and committing and
pushing the store.
Rerun `deploy/install-units.sh` after upgrading to install the updated services.
Rebuild (`npm run build`) to change the code the next run loads from `dist/`.

`deploy/bosun-replies.sh` uses the same review runner, model and optional thinking level.
With no review model it exits immediately. Otherwise it runs
`lb bosun --apply-replies --json --timeout 30` and logs its result to the journal.
An idle check starts no agent, notifier or Git. A successful delivery that confirms an
applied decision can show a best-effort alert with just the request id. A receipt, even
one reporting only unclear items, triggers store staging and a commit and push if there
is a staged diff. Failed runs do not publish from this job.

Systemd retries a failed reply service after ten minutes, with a limit of four starts
in two hours to bound retries on a broken configuration. After three counted failures
on the same reply, the next check exits cleanly without starting an agent and can send
one best-effort alert. A newer reply gets a fresh attempt count in Bosun, but it does
not reset systemd's start limit or recover a failed path unit. The service uses
`Nice=19`, idle I/O scheduling and a 35-minute timeout.

If the reply service hits the start limit, systemd can also mark the path unit failed.
After correcting the configuration, reset the failure and start limit for both units,
restart the watch, and check once for any reply that arrived while it was down:

```bash
systemctl --user reset-failed leeboard-bosun-replies.service leeboard-bosun-replies.path
systemctl --user start leeboard-bosun-replies.path
systemctl --user start leeboard-bosun-replies.service
```

## Requirements

- The store is a git repository with a remote and an upstream branch, so a bare
  `git push` works (the README's `git push -u origin main` does this). Git needs a commit
  identity for that repository.
- `flock` (util-linux) coordinates the two reply checks in the user's runtime directory.
- `node` is on the `PATH` of the systemd user manager. For each enabled LLM pass its
  runner (`pi`, `claude` or `codex`) must be too, and logged in. `claude` uses the Claude
  Code login and ignores `ANTHROPIC_API_KEY`.
- `lb` is on that `PATH` when the owner review is enabled: its agent runs `lb` to inspect
  and close entries.
- Alerts require `notify-send` on that `PATH` and a working desktop notification session
  reachable from the user service. Missing or failing notifications do not fail the job.
- `git push` can authenticate without a prompt, for example through an SSH agent whose
  socket is in the user manager's environment.

Check what the user manager sees with `systemctl --user show-environment`. If something
is missing, set it in the environment file below (for example `PATH=...`), or import it
with `systemctl --user import-environment SSH_AUTH_SOCK`.

## Configure

The units read optional settings from `~/.config/leeboard/bosun.env`
(`EnvironmentFile`; the file may be absent). Plain `KEY=value` lines, no `export`, no
variable expansion. Full and review settings are independent; the review job and
reply check share the review settings. Omit a model to disable its agent runs:

```bash
mkdir -p ~/.config/leeboard
cat > ~/.config/leeboard/bosun.env <<'EOF'
LEEBOARD_BOSUN_RUNNER=pi
LEEBOARD_BOSUN_MODEL=<a model id your runner accepts>
LEEBOARD_BOSUN_THINKING=high
LEEBOARD_BOSUN_REVIEW_RUNNER=codex
LEEBOARD_BOSUN_REVIEW_MODEL=<a model id your review runner accepts>
LEEBOARD_BOSUN_REVIEW_THINKING=high
LEEBOARD_BOSUN_DECISIONS_TO=project:leeboard
EOF
```

| Variable | Meaning |
|---|---|
| `LEEBOARD_BOSUN_RUNNER` | `pi`, `claude` or `codex`; default `pi` |
| `LEEBOARD_BOSUN_MODEL` | Full-pass model id. If unset or empty, quick maintenance takes the place of the full pass |
| `LEEBOARD_BOSUN_THINKING` | Optional reasoning level (pi: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; claude: `low`, `medium`, `high`, `xhigh`, `max`; codex: `none`, `low`, `medium`, `high`, `xhigh`) |
| `LEEBOARD_BOSUN_REVIEW_MODEL` | Model id for review and reply application. If unset or empty, skip both |
| `LEEBOARD_BOSUN_REVIEW_RUNNER` | Runner for review and reply application: `pi`, `claude` or `codex`; default `pi` |
| `LEEBOARD_BOSUN_REVIEW_THINKING` | Optional reasoning level supported by that runner |
| `LEEBOARD_BOSUN_DECISIONS_TO` | Required when review is enabled, with no default. Inbox target: `project:<name>`, `session:<id>`, `harness:<name>` or `any` |
| `LEEBOARD_HOME` | Optional absolute store path, if it is not `~/.leeboard`; use the same value for the CLI, services and installer |

Bosun's quality decides what every future session reads, so choose the model by trying it
(`scripts/bosun-trial.mjs`, see `trials/bosun/README.md`), not by price alone. Try a candidate with a
manual run before you schedule it:

```bash
lb bosun --full --runner pi --model <id> --thinking high
```

## Install

From the repository root, after `npm run build`:

```bash
deploy/install-units.sh
systemctl --user enable --now leeboard-bosun.timer
systemctl --user enable --now leeboard-bosun-replies.path
```

`install-units.sh` writes both services, the daily timer and the reply path unit into
`~/.config/systemd/user` (or `$XDG_CONFIG_HOME/systemd/user`), then reloads systemd.
On upgrade it disables and removes the old reply timer. It does not enable the new
path unit or the daily timer; use the commands above.

For a custom store, pass the same absolute `LEEBOARD_HOME` to the installer (for
example, `LEEBOARD_HOME=/absolute/store deploy/install-units.sh`), configure it for
`lb`, and set it in `bosun.env` for the services. The installer fills in the checkout
path for the services and the store path for the watch. Run it again if either moves.

## Run once now

```bash
systemctl --user start leeboard-bosun.service
systemctl --user start leeboard-bosun-replies.service
```

Each service is a oneshot; the start command waits for the run to end. To check what
starts them automatically:

```bash
systemctl --user list-timers leeboard-bosun.timer
systemctl --user status leeboard-bosun-replies.path
```

## Logs

```bash
journalctl --user -u leeboard-bosun.service            # daily runs, including the backstop
journalctl --user -u leeboard-bosun.service -n 50 -f   # follow a run
journalctl --user -u leeboard-bosun-replies.service    # path-triggered checks and retries
systemctl --user status leeboard-bosun.service leeboard-bosun-replies.service
```

Agent runs leave a record in the store under `state/bosun/<run id>/` (`review-…` for
owner review, `apply-…` for reply application): `run.json`, the prompt, the transcript,
`stderr.log`, and `report.md` if the agent produced a final message. This directory is
git-ignored and stays on this computer.

## Stop and remove

```bash
systemctl --user disable --now leeboard-bosun.timer leeboard-bosun-replies.path
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
rm "$units"/leeboard-bosun.{service,timer} "$units"/leeboard-bosun-replies.{service,path}
systemctl --user daemon-reload
```

Stopping the timer or path unit does not interrupt runs in progress or cancel service
retries. To stop those, stop the corresponding service (`leeboard-bosun.service` or
`leeboard-bosun-replies.service`).
