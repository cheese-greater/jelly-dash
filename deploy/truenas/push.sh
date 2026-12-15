#!/usr/bin/env bash
# Copy this repo to the TrueNAS box and install it into the app's dataset.
# Usage: ./deploy/truenas/push.sh [user@host]
# The target and the dataset come from deploy/site.env (gitignored; copy deploy/site.env.example).
# An argument or an exported JELLYDASH_NAS_TARGET / JELLYDASH_NAS_DIR wins over the file.
# Needs the SSH service enabled on TrueNAS and a user that may sudo.
set -euo pipefail
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SITE_FILE="$SOURCE_DIR/deploy/site.env"
TARGET="${1:-${JELLYDASH_NAS_TARGET:-}}"
NAS_DIR="${JELLYDASH_NAS_DIR:-}"
if [[ -f "$SITE_FILE" ]]; then
	# shellcheck disable=SC1090
	source "$SITE_FILE"
	TARGET="${TARGET:-${JELLYDASH_NAS_TARGET:-}}"
	NAS_DIR="${NAS_DIR:-${JELLYDASH_NAS_DIR:-}}"
fi
if [[ -z "$TARGET" || -z "$NAS_DIR" ]]; then
	echo "missing NAS target or dataset: cp deploy/site.env.example deploy/site.env and fill it in" >&2
	exit 1
fi

STAGING="$(ssh "$TARGET" 'mktemp -d')"
echo "==> copying to $TARGET:$STAGING"
if command -v rsync >/dev/null && ssh "$TARGET" 'command -v rsync >/dev/null'; then
	rsync -az --exclude '__pycache__' --exclude 'site.env' --exclude 'config.toml' "$SOURCE_DIR/jellydash" "$SOURCE_DIR/deploy" "$SOURCE_DIR/config.example.toml" "$TARGET:$STAGING/"
else
	scp -rq "$SOURCE_DIR/jellydash" "$SOURCE_DIR/deploy" "$SOURCE_DIR/config.example.toml" "$TARGET:$STAGING/"
fi
echo "==> installing (sudo on the NAS)"
ssh -t "$TARGET" "sudo env JELLYDASH_NAS_DIR='$NAS_DIR' bash '$STAGING/deploy/truenas/install.sh'; status=\$?; rm -rf '$STAGING'; exit \$status"
