#!/usr/bin/env bash
# Daily Bosun pass (run by leeboard-bosun.timer), then commit and push the store. A reply
# applied by the backstop is committed separately, before the daily commit.
#
# The full and owner-review passes are configured independently in bosun.env.
# Without a full-pass model, run quick maintenance before any owner review.
set -euo pipefail

store="${LEEBOARD_HOME:-$HOME/.leeboard}"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
lb=(node "$repo/dist/cli.js")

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
  if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
    flock -n -E 75 "$XDG_RUNTIME_DIR/leeboard-bosun-replies.lock" "$repo/deploy/bosun-replies.sh" >&2 || replies_status=$?
    if [ "$replies_status" -eq 75 ]; then
      echo 'Bosun reply check already running; skipping daily backstop.' >&2
      replies_status=0
    fi
  else
    "$repo/deploy/bosun-replies.sh" >&2 || replies_status=$?
  fi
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
