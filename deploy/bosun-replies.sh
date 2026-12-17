#!/usr/bin/env bash
# Check for owner replies, then publish the store only after a successful delivery.
set -euo pipefail

[ -n "${LEEBOARD_BOSUN_REVIEW_MODEL:-}" ] || exit 0
store="${LEEBOARD_HOME:-$HOME/.leeboard}"
script_dir=${BASH_SOURCE[0]%/*}
[ "$script_dir" != "${BASH_SOURCE[0]}" ] || script_dir=.
repo="$(CDPATH= cd -- "$script_dir/.." && pwd)"
args=(bosun --apply-replies --json --timeout 30 --runner "${LEEBOARD_BOSUN_REVIEW_RUNNER:-pi}"
  --model "$LEEBOARD_BOSUN_REVIEW_MODEL")
if [ -n "${LEEBOARD_BOSUN_REVIEW_THINKING:-}" ]; then
  args+=(--thinking "$LEEBOARD_BOSUN_REVIEW_THINKING")
fi

status=0
result="$(node "$repo/dist/cli.js" "${args[@]}")" || status=$?
printf '%s\n' "$result"
[ "$status" -eq 0 ] || exit "$status"
[ "$result" != '{"skipped":true,"reason":"no new reply"}' ] || exit 0

fields="$(node -e '
  const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const id = typeof result.requestId === "string" && /^request-[a-z0-9-]+$/.test(result.requestId) ? result.requestId : "";
  console.log(result.requestChanged === true, result.applied === true, id);
' <<< "$result")"
read -r changed applied request_id <<< "$fields"
if [ "$applied" = true ] && [ -n "$request_id" ] && command -v notify-send >/dev/null; then
  notify-send 'Bosun owner replies' "Request: $request_id" || :
fi

if [ "$changed" = true ]; then
  cd "$store"
  git add -A
  if ! git diff --cached --quiet; then
    git commit -q -m "Bosun owner replies $(date -u +%Y-%m-%d)"
    git push -q
  fi
fi
