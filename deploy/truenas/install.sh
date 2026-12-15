#!/usr/bin/env bash
# Runs on the NAS (push.sh calls it): copies the code into the app's dataset and restarts the app.
# Usage: sudo ./deploy/truenas/install.sh
set -euo pipefail

APP_DIR="${JELLYDASH_NAS_DIR:-}"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [[ $EUID -ne 0 ]]; then
	echo "run with sudo: sudo $0" >&2
	exit 1
fi
if [[ -z "$APP_DIR" ]]; then
	echo "set JELLYDASH_NAS_DIR to the app's dataset (push.sh passes it from deploy/site.env)" >&2
	exit 1
fi
if [[ ! -d "$APP_DIR" ]]; then
	echo "$APP_DIR does not exist. Create the dataset first (Datasets > <pool>/appdata > Add Dataset," >&2
	echo "name jellydash, preset Apps), or set JELLYDASH_NAS_DIR." >&2
	exit 1
fi

echo "==> files in $APP_DIR"
rm -rf "$APP_DIR/jellydash"
cp -r "$SOURCE_DIR/jellydash" "$APP_DIR/"
find "$APP_DIR/jellydash" -name '__pycache__' -type d -prune -exec rm -rf {} +
# The YAML in the repo names no dataset; the copy here has this NAS's path filled in.
sed "s#__APP_DIR__#$APP_DIR#g" "$SOURCE_DIR/deploy/truenas/app.yaml" > "$APP_DIR/app.yaml"
# Mounted writable at /data: the temperature alerts are stored here.
mkdir -p "$APP_DIR/data"
if [[ ! -f "$APP_DIR/config.toml" ]]; then
	cp "$SOURCE_DIR/config.example.toml" "$APP_DIR/config.toml"
fi
# The config holds the API key, and the container runs as root, so nobody else needs to read it.
chown -R root:root "$APP_DIR/jellydash" "$APP_DIR/app.yaml" "$APP_DIR/config.toml"
chmod 600 "$APP_DIR/config.toml"

CONTAINERS=$(docker ps -aq --filter 'name=jellydash' || true)
if [[ -n "$CONTAINERS" ]]; then
	echo "==> restarting the app"
	# shellcheck disable=SC2086
	docker restart $CONTAINERS >/dev/null
	echo "jellydash is up on port $(grep -E '^port *= *' "$APP_DIR/config.toml" | head -1 | sed -E 's/.*= *([0-9]+).*/\1/')"
else
	echo
	echo "Files are in place. The app does not exist yet:"
	echo "  Apps > Discover Apps > three-dot menu > Install via YAML"
	echo "  name: jellydash, YAML: the contents of $APP_DIR/app.yaml"
fi
if grep -qE '^api_key *= *"" *$' "$APP_DIR/config.toml"; then
	echo
	echo "Put the TrueNAS API key in $APP_DIR/config.toml (api_key under [truenas]):"
	echo "  sudo nano $APP_DIR/config.toml"
	echo "then restart the app (Apps > jellydash > Restart, or run this script again)."
fi
