"""One list of everything that has an update waiting: the NAS (TrueNAS), every installed app, and the
router's firmware and packages.

TrueNAS already checks its update server and the app catalog, so those come from the TrueNAS
collector. The router reports its OpenWrt release, which this compares with the newest stable one
that downloads.openwrt.org lists, and the upgradable packages its cron job last found.
"""

import re
import time

from ..util import http_probe, redact_url


OPENWRT_REFRESH_SECONDS = 6 * 3600
OPENWRT_RETRY_SECONDS = 1800
# The router's cron job refreshes the package list every six hours; a list older than this means
# the job stopped running.
PACKAGES_STALE_SECONDS = 2 * 86400


def version_tuple(text):
    """'24.10.2' -> (24, 10, 2); None for a snapshot or anything without a leading number."""
    match = re.match(r'v?(\d+(?:\.\d+)*)', str(text or ''))
    return tuple(int(part) for part in match.group(1).split('.')) if match else None


def is_older(current, latest):
    """True when current is an older release than latest. A pre-release such as 24.10.0-rc4 is older
    than the release of the same number."""
    current_parts, latest_parts = version_tuple(current), version_tuple(latest)
    if current_parts is None or latest_parts is None:
        return False
    if current_parts != latest_parts:
        return current_parts < latest_parts
    return '-' in str(current) and '-' not in str(latest)


class OpenWrtReleases:
    """The newest stable OpenWrt release, from the .versions.json file of the download server."""

    def __init__(self, url, timeout=5.0):
        self.url = str(url or '').strip()
        self.timeout = timeout
        self._latest = None
        self._error = None
        self._next_check = 0.0

    def latest(self):
        """(version, error); cached, so the download server is asked a few times a day at most."""
        if not self.url:
            return None, None
        now = time.monotonic()
        if now >= self._next_check:
            probe = http_probe(self.url, timeout=self.timeout, want_json=True)
            payload = probe['json'] if probe['ok'] and isinstance(probe['json'], dict) else None
            version = str(payload.get('stable_version') or '') if payload else ''
            if version:
                self._latest, self._error = version, None
                self._next_check = now + OPENWRT_REFRESH_SECONDS
            else:
                self._error = f"{redact_url(self.url)}: {probe['error'] or 'no stable_version in the answer'}"
                self._next_check = now + OPENWRT_RETRY_SECONDS
        return self._latest, self._error


class UpdateCollector:
    def __init__(self, router_config, services_config):
        self.openwrt = OpenWrtReleases(router_config.get('openwrt_releases_url'),
                                       float(router_config.get('timeout', 4.0)) + 2)
        # TrueNAS app name -> the name its services row shows, so both boxes call it the same.
        self.service_by_app = {str(service['app']): str(service.get('name') or service['app'])
                               for service in services_config or [] if service.get('app')}

    def collect(self, truenas, router, services):
        """Build the updates box and mark the services rows whose app has an update.
        services is the services collector's list, changed in place."""
        truenas = truenas or {}
        router = router or {}
        items = []
        problems = []
        if not truenas.get('available'):
            problems.append(f"truenas api unavailable: {truenas.get('error') or 'no answer yet'}")
        system_update = truenas.get('system_update')
        if system_update:
            items.append({'name': 'nas', 'kind': 'truenas', 'current': truenas.get('version'),
                          'latest': system_update.get('version'), 'available': system_update['available'],
                          'note': system_update.get('error')})
        release = router.get('release')
        if release:
            items.append(self._router_item(release, problems))
        elif router.get('enabled') and router.get('available'):
            problems.append('the router reports no release (update deploy/router/temps on the router)')
        if router.get('enabled') and router.get('available'):
            items.append(self._packages_item(router.get('packages')))
        apps = truenas.get('apps') or []
        app_by_name = {}
        for app in sorted(apps, key=lambda app: not (app['upgrade_available'] or app['image_update'])):
            note = None
            if app['image_update'] and not app['upgrade_available']:
                note = 'newer image available'
            elif app['image_update']:
                note = 'newer image available too'
            item = {'name': self.service_by_app.get(app['name'], app['name']), 'kind': 'app',
                    'current': app['version'], 'latest': app['latest_version'],
                    'available': app['upgrade_available'] or app['image_update'], 'note': note,
                    'state': app['state']}
            app_by_name[app['name']] = item
            items.append(item)
        service_names = {display_name: app_name for app_name, display_name in self.service_by_app.items()}
        for service in services or []:
            item = app_by_name.get(service_names.get(service.get('name')))
            service['update'] = (item['latest'] or 'image') if item and item['available'] else None
        return {'checked': truenas.get('system_update') is not None or truenas.get('apps') is not None
                or release is not None,
                'items': items, 'count': sum(1 for item in items if item['available']), 'problems': problems}

    def _router_item(self, release, problems):
        distribution = release.get('distribution') or 'router'
        item = {'name': 'router', 'kind': distribution.lower(), 'current': release.get('version'), 'latest': None,
                'available': False, 'note': release.get('target')}
        if 'openwrt' not in distribution.lower():
            return item
        latest, error = self.openwrt.latest()
        if error:
            problems.append(f'openwrt release check: {error}')
        if latest and is_older(release.get('version'), latest):
            item.update(latest=latest, available=True)
        return item

    @staticmethod
    def _packages_item(packages):
        item = {'name': 'router packages', 'kind': 'packages', 'current': None, 'latest': None, 'available': False,
                'note': None, 'checked_at': None, 'packages': []}
        if not packages:
            item['note'] = 'not checked yet: the router runs deploy/router/jellydash-packages from cron'
            return item
        count = packages['count']
        item.update(kind=packages['manager'] or 'packages', checked_at=packages['checked_at'],
                    available=count > 0, packages=packages['upgradable'],
                    current='up to date' if not count else None,
                    latest=f"{count} upgradable" if count else None)
        notes = [packages['error']] if packages['error'] else []
        if packages['checked_at'] and time.time() - packages['checked_at'] > PACKAGES_STALE_SECONDS:
            notes.append('list is stale: is the cron job still running?')
        item['note'] = '; '.join(notes) or None
        return item
