#!/usr/bin/env bash
# Daily Bosun pass (run by leeboard-bosun.timer), then commit and push the store so each
# day's changes are one reviewable commit.
#
# The full and owner-review passes are configured independently in bosun.env.
# Without a full-pass model, run quick maintenance before any owner review.
set -euo pipefail

store="${LEEBOARD_HOME:-$HOME/.leeboard}"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
lb=(node "$repo/dist/cli.js")

# The service marks itself running under this lock in ExecStartPre. Block new
# starts and wait for systemd to clean up any earlier check's runtime directory.
reply_backstop() (
  if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
    wait_limit=$((35 * 60)) # reply service timeout
    deadline=$((SECONDS + wait_limit))
    exec 9>"$XDG_RUNTIME_DIR/leeboard-bosun-replies.lock" || exit $?
    flock -w "$wait_limit" 9 || exit $?
    while [ -e "$XDG_RUNTIME_DIR/leeboard-bosun-replies/running" ]; do
      if (( SECONDS >= deadline )); then
        echo 'Timed out waiting for the Bosun reply service' >&2
        exit 1
      fi
      sleep 1
    done
  fi
  "$repo/deploy/bosun-replies.sh" 9>&-
  exit $?
)

status=0
if [ -n "${LEEBOARD_BOSUN_MODEL:-}" ]; then
  "${lb[@]}" bosun --full --if-changed --runner "${LEEBOARD_BOSUN_RUNNER:-pi}" --model "$LEEBOARD_BOSUN_MODEL" \
    ${LEEBOARD_BOSUN_THINKING:+--thinking "$LEEBOARD_BOSUN_THINKING"} --timeout 30 || status=$?
else
  "${lb[@]}" bosun || status=$?
fi

if [ -n "${LEEBOARD_BOSUN_REVIEW_MODEL:-}" ]; then
  # Run directly so the backstop neither spends a service start nor loses the exit code.
  replies_status=0
  reply_backstop >&2 || replies_status=$?
  if [ "$status" -eq 0 ]; then status=$replies_status; fi

  review=(bosun --review --json --timeout 30 --runner "${LEEBOARD_BOSUN_REVIEW_RUNNER:-pi}"
    --model "$LEEBOARD_BOSUN_REVIEW_MODEL" --decisions-to "${LEEBOARD_BOSUN_DECISIONS_TO:-}")
  if [ -n "${LEEBOARD_BOSUN_REVIEW_THINKING:-}" ]; then
    review+=(--thinking "$LEEBOARD_BOSUN_REVIEW_THINKING")
  fi
  review_status=0
  review_json="$("${lb[@]}" "${review[@]}")" || review_status=$?
  printf '%s\n' "$review_json"
  if [ "$status" -eq 0 ]; then status=$review_status; fi

  if [ "$review_status" -eq 0 ] && command -v notify-send >/dev/null; then
    if request_id="$(node -e '
      const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      if (result.requestChanged === true && typeof result.requestId === "string" && result.requestId.trim()) {
        process.stdout.write(result.requestId);
      }
    ' <<< "$review_json" 2>/dev/null)" && [ -n "$request_id" ]; then
      notify-send 'Bosun owner review' "Request: $request_id" || :
    fi
  fi
fi

# Commit whatever is in the store, including other sessions' entries, even after a failed
# pass: the store is the record, and the failed run's report sits in the git-ignored state/.
cd "$store"
git add -A
if ! git diff --cached --quiet; then
  git commit -q -m "Daily Bosun pass $(date -u +%Y-%m-%d)"
  git push -q
fi
exit "$status"
