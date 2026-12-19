#!/usr/bin/env bash
# Install the Bosun systemd user units for this checkout, without enabling them.
# Run again after moving the checkout or store. See deploy/README.md to enable the units.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
store="${LEEBOARD_HOME:-$HOME/.leeboard}"
[[ "$store" == /* ]] || store="$PWD/$store"
# Escape systemd specifiers and sed replacement characters.
store_replacement="$(printf '%s' "$store" | sed -e 's/%/%%/g' -e 's/[\\&|]/\\&/g')"

mkdir -p "$units"
for unit in leeboard-bosun leeboard-bosun-replies; do
  sed "s|@REPO@|$repo|g" "$repo/deploy/$unit.service.in" > "$units/$unit.service"
done
cp "$repo/deploy/leeboard-bosun.timer" "$units/leeboard-bosun.timer"
sed "s|@STORE@|$store_replacement|g" "$repo/deploy/leeboard-bosun-replies.path.in" > "$units/leeboard-bosun-replies.path"

old_timer="$units/leeboard-bosun-replies.timer"
if [[ -e "$old_timer" || -L "$old_timer" ]]; then
  systemctl --user disable --now leeboard-bosun-replies.timer
  rm -f -- "$old_timer"
fi
systemctl --user daemon-reload
echo "installed leeboard-bosun and leeboard-bosun-replies units in $units"
