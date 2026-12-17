#!/usr/bin/env bash
# Install the Bosun systemd user units for this checkout, without enabling them.
# Run again after moving the checkout. See deploy/README.md to enable the timers.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$units"
for unit in leeboard-bosun leeboard-bosun-replies; do
  sed "s|@REPO@|$repo|g" "$repo/deploy/$unit.service.in" > "$units/$unit.service"
  cp "$repo/deploy/$unit.timer" "$units/$unit.timer"
done
systemctl --user daemon-reload
echo "installed leeboard-bosun and leeboard-bosun-replies units in $units"
