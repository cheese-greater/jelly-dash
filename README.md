# jellydash

A single-page, btop-flavoured diagnostics dashboard for a TrueNAS box (built for a UGREEN
DXP4800 Plus on TrueNAS Community Edition 25.10), in the Dracula palette. Python standard
library only: no pip, no node, nothing to build. It runs on the NAS as a Custom App.

It shows, refreshing every two seconds:

- **cpu / mem**: per-core bars, history graphs, frequency, temperature, load, and the
  integrated GPU (busy share per engine and the processes using it, such as a transcode); the
  ZFS ARC gets its own memory bar and does not count as used memory
- **truenas**: version, overall health, and the alerts from the bell in the TrueNAS UI (SMART
  failures, degraded pools, failed tasks)
- **temp alerts**: one entry each time the CPU, a drive or a router sensor reaches its critical
  temperature, with the peak, how long it lasted, and what the NAS was doing when it began
  (CPU use per app and host process, the disks moving data, load, fan); kept for five days
- **zfs**: one row per pool (layout, status, usable space as the TrueNAS UI counts it, last
  scrub, fragmentation, device errors), its vdev members with their read/write/checksum error
  counters, the largest datasets with snapshot space and compression ratio, the boot pool, and
  the read cache (how much RAM the ARC holds and the share of reads it serves)
- **disks**: every physical drive with model, size, temperature, busy time, SMART health and
  wear, the pool it belongs to, read/write rates and a graph
- **power**: mains vs battery from the UPS through NUT (TrueNAS's UPS service): charge,
  runtime left, load, mains and battery voltage, replace-battery and overload flags, self-test
- **net**: default interface, link speed, addresses, rx/tx graph, every other interface, and
  the router's temperature sensors and fan speed
- **wireguard**: the router's WireGuard interfaces and peers (tunnel address, endpoint, last
  handshake, traffic), and who is viewing the page right now (LAN, which WireGuard peer, or
  through Nginx Proxy Manager)
- **services**: Jellyfin, SearXNG and Nginx Proxy Manager (app container state, HTTP health probe, version,
  uptime, latency, memory, restarts); add more in the config
- **updates**: everything with an update waiting: the NAS (TrueNAS), every installed app (a newer
  catalog version or a newer image, as TrueNAS's own checks found them), the router's OpenWrt
  firmware against the newest stable release, and the router's upgradable packages; services rows
  get an `update` tag too. Nothing is installed from the dashboard: TrueNAS and the router do that
- **proc**: top processes by CPU share, for the whole NAS

Pools, datasets and alerts come from the WebSocket JSON-RPC API (`wss://<nas>/api/current`).
The REST API is deprecated and removed in TrueNAS 27, so it is not used anywhere. ARC numbers
come straight from the kernel (`/proc/spl/kstat/zfs/arcstats`).

## Install

Target layout: an apps pool, the dashboard as a Custom App on the stock `python` image
with the code bind-mounted from a dataset.

1. **Dataset.** Datasets, select `<pool>/appdata`, Add Dataset: name `jellydash`, preset Apps.
2. **API key.** Create a user for the dashboard with the Read-Only Admin role (Credentials,
   Users), then create an API key for that user and copy it; it is shown once. Read-only is
   enough: the dashboard only calls `system.info`, `pool.query`, `pool.dataset.query`,
   `boot.get_state`, `alert.list`, `disk.temperatures`, `update.status` (or
   `update.check_available` before 25.10) and `app.query`. Of the app entries it keeps only names,
   states, versions and the update flags, never their config or notes.
3. **Files.** Enable the SSH service (System, Services), then from this machine:

   ```sh
   cp deploy/site.env.example deploy/site.env   # then set the SSH login and the dataset path
   ./deploy/truenas/push.sh
   ```

   `deploy/site.env` is gitignored, so your hostnames and paths stay out of the repo. The
   script copies the code to that dataset and, on the first run, the config
   from [config.example.toml](config.example.toml). An existing config is never overwritten.
4. **Key into the config.** On the NAS: `sudo nano <dataset>/config.toml`
   and paste the key into `api_key` under `[truenas]`. Check the Jellyfin port there too.
5. **App.** Apps, Discover Apps, three-dot menu, Install via YAML. Name it `jellydash` and paste
   the `app.yaml` that push.sh left in the dataset (`sudo cat <dataset>/app.yaml`): it is
   [deploy/truenas/app.yaml](deploy/truenas/app.yaml) with your dataset path filled in.

The dashboard is then at `http://<nas>:8585`. After changing code, run `push.sh` again; it
restarts the app. After changing only the config, restart the app from the Apps page.

Things to know:

- The API key only works over TLS. TrueNAS revokes a key the moment it is sent over plain
  `ws://` or `http://`, so the dashboard refuses any `url` that is not `wss://`.
- The container runs as root with the host network and PID namespace and the Docker socket,
  which is what lets it see the whole machine. It has no login, so keep it on the LAN and
  WireGuard; do not give it a public proxy host in Nginx Proxy Manager.
- SMART health, power-on time and NVMe wear come from the NAS's own `smartctl`: TrueNAS 25.10
  has no SMART call in its API, and the python image has no `smartctl`, so the container is
  `privileged` and enters the host's mount namespace to run it (`smartctl_command` in the
  config). To avoid a privileged container, drop that line from the YAML and set `smart = false`;
  TrueNAS still raises its own alert for a failing drive, which the truenas box shows.
- If the truenas box says the key was rejected, make a new key; the dashboard retries every
  five minutes, or at once after an app restart.
- If an API call is refused (a missing role, a method renamed by a TrueNAS update), the rest
  keeps working and the truenas box names the call on an `api` line.

## Install it as an app

The page is a Progressive Web App: a manifest, icons and a small service worker that caches
the page shell, so the installed app opens instantly and shows DISCONNECTED when the NAS is
unreachable instead of a browser error. Live data is never cached.

Browsers only offer installation on HTTPS. Nginx Proxy Manager can front the dashboard: add a
proxy host for it pointing at the NAS on port 8585 with a certificate the browser trusts (the
action dialog's output stream sends `X-Accel-Buffering: no`, so nginx passes it through
unbuffered). NPM sends
`X-Real-IP`, which the dashboard believes only from `trusted_proxies` (loopback and the TrueNAS
app networks by default). To mount it under a path instead, add a custom location `/jellydash`
and set `base_path = "/jellydash"` under `[server]`; the bare LAN URL keeps working. Then:

- **Chrome / Edge / Brave on desktop and Android**: click the `install app` button in the
  top bar (it appears once the browser deems the page installable), or the install icon in
  the address bar.
- **iPhone / iPad (Safari)**: Share, then "Add to Home Screen". It opens full screen with
  the Dracula status bar.
- **Firefox on Android**: menu, then "Install" or "Add to Home screen".

Over plain `http://<nas>:8585` the page works exactly the same in a tab, but there is no
install prompt and no offline shell, since neither is allowed on an insecure origin.

### Android TV

A TV with no Google account cannot install the PWA, and its launcher only shows apps with a
Leanback banner. `tv/` is a small WebView wrapper APK that shows the dashboard full screen with
its own home screen tile. It needs the Android SDK and a JDK with `javac`; no Gradle.

```sh
# set JELLYDASH_TV_URL in deploy/site.env (or pass the URL as an argument), then:
./tv/build.sh
adb connect <tv-ip>:5555
adb -s <tv-ip>:5555 install -r tv/build/jellydash-tv.apk
```

On the remote, Back goes back a page (or exits), and Menu reloads. The screen stays on while the
app is open. If the NAS is unreachable it shows the error and retries every 10 seconds.
Uninstall with `adb uninstall lan.jellydash.tv`.

## Configuration

See [config.example.toml](config.example.toml); every key has a comment. The things most
likely to need a change:

- **truenas**: `url` (add the port if the web UI's HTTPS port is not 443, for example after moving it so Nginx Proxy Manager can have 443) and `api_key`.
- **UPS**: `source = "nut"` reads the UPS from TrueNAS's UPS service on `localhost:3493` using
  NUT's own TCP protocol. It takes the first UPS that upsd lists; set `nut_ups` to pin a name.
  No login is needed for read-only queries (same as `upsc`). `source = "none"` hides the box.
- **services**: each entry names an app container (globs work, `ix-jellyfin-*`) and optionally
  a health URL and a version URL. `url` can be a list and the first that answers wins.
- **router**: `[router] url` points at a JSON endpoint on the router that lists its temperature
  sensors and fan speed (the format is in the example config). The certificate is not verified
  by default, since routers serve a self-signed one. Empty by default, which hides the section.
  The temps CGI script itself is [deploy/router/temps](deploy/router/temps) (`/www/cgi-bin/temps`).
  It answers only the addresses listed in `/etc/jellydash.allow` on the router (normally just the
  NAS) and refuses everyone else with 403. It also reports the router's release from
  `/etc/openwrt_release`, which the updates box compares with the newest stable release at
  `openwrt_releases_url` (`downloads.openwrt.org`, every six hours; `""` turns that off).
- **router packages**: refreshing the package index takes a while and a few MB of the router's
  RAM, so the router does it from cron instead of on every poll.
  [deploy/router/jellydash-packages](deploy/router/jellydash-packages) runs `opkg update` (or
  `apk update` on OpenWrt 25.x), lists the upgradable packages into `/tmp/jellydash-packages.json`,
  and the temps CGI script passes that file on. It only lists; nothing is upgraded. Copy it to
  `/usr/libexec/` on the router, `chmod +x`, run it once, and add
  `17 */6 * * * /usr/libexec/jellydash-packages` to `/etc/crontabs/root`, then
  `/etc/init.d/cron restart`. After a reboot the list is empty until the next run.
- **wireguard**: the router's endpoint also carries a `wireguard` object, printed by
  [deploy/router/jellydash-wireguard](deploy/router/jellydash-wireguard) (copy it to
  `/usr/libexec/` on the router and add its output to the temps CGI script). It uses only the
  `wg show` subcommands that never print secrets and sends no key of any kind; never replace it
  with `wg show all dump`, which prints the private and preshared keys. `[wireguard] subnets`
  (empty by default) marks visitors from the tunnel subnet.
- **alerts**: `[alerts]` sets the critical temperatures (CPU, HDD, SSD, NVMe; the router's
  sensors use their own limits). An excursion ends once the sensor is `clear_margin_c` below
  its limit, and going critical again within `merge_minutes` extends the same alert instead of
  adding one. Alerts live for `retention_days`, at most `max_alerts` of them, in
  `/data/alerts.json` (the `data` directory of the app's dataset, mounted writable by the YAML).
- **actions**: optional top-bar buttons that run a command inside the container and stream its
  output into a dialog. None are defined by default.

## Run it locally

```sh
python3 -m jellydash            # http://127.0.0.1:8585 with defaults
JELLYDASH_CONFIG=config.example.toml JELLYDASH_PORT=9000 python3 -m jellydash -v
```

Away from the NAS the truenas and zfs boxes report that the API is unavailable; the rest of
the page still renders.

## Layout

- `jellydash/server.py`: threaded HTTP server; `/` serves the page, `/api/status` the JSON
- `jellydash/sampler.py`: background threads (fast loop for cpu/mem/gpu/arc/net/disk/power/processes,
  slow loop for the TrueNAS API, services, router with WireGuard, and SMART) plus the ring-buffer
  history for the graphs
- `jellydash/alerts.py`: the critical temperature alerts and their JSON store
- `jellydash/collectors/`: one module per data source, all read-only and failure-tolerant
- `jellydash/websocket.py`, `jellydash/docker_api.py`: small standard-library clients for the
  TrueNAS API and the Docker Engine socket
- `jellydash/static/`: the page (`index.html`, `style.css`, `app.js`); no dependencies
- `deploy/truenas/`: the Custom App YAML, the installer that runs on the NAS and the push script
- `deploy/router/`: the WireGuard status script that runs on the router
- `tv/`: the Android TV wrapper APK (manifest, one activity, icons, `build.sh`)
