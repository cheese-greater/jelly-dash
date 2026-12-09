#!/usr/bin/env bash
# Copy this repo to the TrueNAS box and install it into the app's dataset.
# Usage: ./deploy/truenas/push.sh [user@host]      e.g. truenas_admin@truenas-scale
# The target can also come from $JELLYDASH_NAS_TARGET or deploy/truenas/target (one line, gitignored).
# Needs the SSH service enabled on TrueNAS and a user that may sudo.
set -euo pipefail
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TARGET="${1:-${JELLYDASH_NAS_TARGET:-}}"
if [[ -z "$TARGET" && -f "$SOURCE_DIR/deploy/truenas/target" ]]; then
	TARGET="$(head -n1 "$SOURCE_DIR/deploy/truenas/target" | tr -d '[:space:]')"
fi
if [[ -z "$TARGET" ]]; then
	echo "usage: $0 user@host   (or put user@host in deploy/truenas/target, or export JELLYDASH_NAS_TARGET)" >&2
	exit 1
fi

STAGING="$(ssh "$TARGET" 'mktemp -d')"
echo "==> copying to $TARGET:$STAGING"
if command -v rsync >/dev/null && ssh "$TARGET" 'command -v rsync >/dev/null'; then
	rsync -az --exclude '__pycache__' "$SOURCE_DIR/jellydash" "$SOURCE_DIR/deploy" "$SOURCE_DIR/config.example.toml" "$TARGET:$STAGING/"
else
	scp -rq "$SOURCE_DIR/jellydash" "$SOURCE_DIR/deploy" "$SOURCE_DIR/config.example.toml" "$TARGET:$STAGING/"
fi
echo "==> installing (sudo on the NAS)"
ssh -t "$TARGET" "sudo env JELLYDASH_NAS_DIR='${JELLYDASH_NAS_DIR:-/mnt/fast/appdata/jellydash}' bash '$STAGING/deploy/truenas/install.sh'; status=\$?; rm -rf '$STAGING'; exit \$status"
