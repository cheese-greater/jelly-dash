"""TrueNAS: ZFS pools, datasets, alerts and version over the JSON-RPC 2.0 WebSocket API (/api/current).

The REST API is deprecated and goes away in TrueNAS 27, so only the WebSocket API is used.
TrueNAS revokes an API key the moment it is sent over a connection without TLS, so this
module refuses any URL that is not wss://.
"""

import html
import json
import os
import re
import threading
import time
from datetime import datetime
from urllib.parse import urlsplit

from ..util import redact_url
from ..websocket import WebSocket

RETRY_AFTER_FAILURE_SECONDS = 30
RETRY_AFTER_REJECTED_KEY_SECONDS = 300
SYSTEM_INFO_REFRESH_SECONDS = 600
TEMPERATURE_REFRESH_SECONDS = 300
DATASET_REFRESH_SECONDS = 60
# TrueNAS itself checks its update server and the app catalog on its own schedule; these only read
# what it found, so they need not run often.
SYSTEM_UPDATE_REFRESH_SECONDS = 3600
APPS_REFRESH_SECONDS = 600
DATASET_PROPERTIES = ['used', 'available', 'usedbysnapshots', 'compressratio']
ALERT_LEVEL_ORDER = ['EMERGENCY', 'ALERT', 'CRITICAL', 'ERROR', 'WARNING', 'NOTICE', 'INFO']


class RpcError(Exception):
    """The server answered, but with a JSON-RPC error (unknown method, missing role, bad params)."""


class TrueNASClient:
    """One persistent, authenticated JSON-RPC connection, reopened on demand."""

    def __init__(self, url, api_key, verify_tls=False, timeout=10.0):
        self.url = url
        self.api_key = api_key
        self.verify_tls = verify_tls
        self.timeout = timeout
        self._connection = None
        self._next_id = 0
        self._retry_at = 0.0
        self._last_error = None
        self._lock = threading.Lock()

    def close(self):
        if self._connection is not None:
            self._connection.close()
            self._connection = None

    def _fail(self, message, delay=RETRY_AFTER_FAILURE_SECONDS):
        self.close()
        self._last_error = message
        self._retry_at = time.monotonic() + delay
        raise OSError(message)

    def _exchange(self, method, params):
        self._next_id += 1
        request_id = self._next_id
        self._connection.send_text(json.dumps({'jsonrpc': '2.0', 'id': request_id, 'method': method,
                                               'params': params}))
        while True:
            message = json.loads(self._connection.recv_text())
            if not isinstance(message, dict) or message.get('id') != request_id:
                continue
            if message.get('error'):
                error = message['error']
                reason = ((error.get('data') or {}).get('reason') if isinstance(error.get('data'), dict) else None)
                raise RpcError(f"{method}: {reason or error.get('message') or 'error'}")
            return message.get('result')

    def _connect(self):
        if urlsplit(self.url).scheme != 'wss':
            self._fail('truenas.url must start with wss:// (TrueNAS revokes an API key sent without TLS)',
                       RETRY_AFTER_REJECTED_KEY_SECONDS)
        try:
            self._connection = WebSocket(self.url, timeout=self.timeout, verify_tls=self.verify_tls)
            accepted = self._exchange('auth.login_with_api_key', [self.api_key])
        except RpcError as error:
            self._fail(f'login failed: {error}', RETRY_AFTER_REJECTED_KEY_SECONDS)
        except (OSError, ValueError) as error:
            self._fail(f'{redact_url(self.url)}: {getattr(error, "strerror", None) or error}')
        if not accepted:
            self._fail('API key rejected (wrong, expired or revoked): create a new one in the TrueNAS UI',
                       RETRY_AFTER_REJECTED_KEY_SECONDS)

    def call(self, method, *params):
        """Call a method and return its result. Raises OSError when the server cannot be reached
        or the login fails, RpcError when the method itself is refused."""
        with self._lock:
            if self._connection is None:
                if time.monotonic() < self._retry_at:
                    raise OSError(self._last_error or 'waiting before reconnecting')
                self._connect()
            try:
                return self._exchange(method, list(params))
            except (OSError, ValueError) as error:
                self._fail(f'{redact_url(self.url)}: {getattr(error, "strerror", None) or error}')


def _epoch_seconds(value):
    """API datetimes arrive as {"$date": milliseconds}; tolerate ISO strings and plain numbers too."""
    if isinstance(value, dict):
        value = value.get('$date')
        return value / 1000.0 if isinstance(value, (int, float)) else None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, str) and value:
        try:
            return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
        except ValueError:
            return None
    return None


def _plain_text(markup):
    text = re.sub(r'<br\s*/?>|</p>|</li>', ' ', markup or '', flags=re.IGNORECASE)
    return re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', '', text))).strip()


def _number(value):
    """ZFS hands numbers over as text now and then ("3" percent fragmentation, "1.25x" compression)."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    try:
        return float(str(value).rstrip('%x'))
    except ValueError:
        return None


def _leaf_disks(vdev, role, group=None):
    """Flatten a vdev into its member disks, whatever the nesting (mirror, raidz, replacing, spare).
    Each disk remembers the top-level vdev it belongs to (mirror-0, raidz1-1); a lone disk has none."""
    children = vdev.get('children') or []
    if children:
        disks = []
        for child in children:
            disks.extend(_leaf_disks(child, role, group or vdev.get('name')))
        return disks
    stats = vdev.get('stats') or {}
    return [{
        'name': vdev.get('disk'),
        'device': vdev.get('device') or vdev.get('name'),
        'role': role,
        'vdev': group,
        'status': vdev.get('status'),
        'read_errors': stats.get('read_errors') or 0,
        'write_errors': stats.get('write_errors') or 0,
        'checksum_errors': stats.get('checksum_errors') or 0
    }]


def _layout(data_vdevs):
    kinds = [str(vdev.get('type') or '').lower() for vdev in data_vdevs]
    kinds = ['stripe' if kind == 'disk' else kind for kind in kinds]
    if not kinds:
        return None
    if len(set(kinds)) == 1:
        return kinds[0] if len(kinds) == 1 or kinds[0] == 'stripe' else f'{len(kinds)}x {kinds[0]}'
    return ' + '.join(kinds)


def _text(value):
    return str(value) if isinstance(value, (str, int, float)) and not isinstance(value, bool) and value != '' else None


def summarize_system_update(answer):
    """The OS update TrueNAS knows of. update.status (25.10 and later) answers
    {"code": "NORMAL", "error": null, "status": {"new_version": {"version": ...} or null, ...}};
    update.check_available (earlier releases) answers {"status": "AVAILABLE", "version": ...}."""
    if not isinstance(answer, dict):
        return None
    status = answer.get('status')
    if isinstance(status, dict):
        new_version = status.get('new_version')
        version = _text(new_version.get('version')) if isinstance(new_version, dict) else _text(new_version)
        error = _text(answer.get('error')) if answer.get('code') == 'ERROR' else None
        return {'available': version is not None, 'version': version, 'error': error}
    if isinstance(status, str):
        return {'available': status == 'AVAILABLE', 'version': _text(answer.get('version')),
                'error': None if status in ('AVAILABLE', 'UNAVAILABLE') else status.replace('_', ' ').lower()}
    return None


def summarize_apps(apps):
    """Installed apps and whether the catalog or the image registry has something newer. Only the
    fields named here are kept: an app entry also carries its config and notes, which can hold
    passwords, and none of that may reach the page."""
    summaries = []
    for app in apps or []:
        if not isinstance(app, dict):
            continue
        metadata = app.get('metadata') if isinstance(app.get('metadata'), dict) else {}
        upgrade_available = bool(app.get('upgrade_available'))
        latest = None
        if upgrade_available:
            catalog_version = _text(app.get('latest_version'))
            latest = _text(app.get('latest_app_version')) or (f'catalog {catalog_version}' if catalog_version else None)
        summaries.append({
            'name': _text(app.get('name')) or _text(app.get('id')) or '?',
            'state': _text(app.get('state')),
            'custom': bool(app.get('custom_app')),
            'version': _text(metadata.get('app_version')) or _text(app.get('human_version')) or _text(app.get('version')),
            'upgrade_available': upgrade_available,
            'latest_version': latest,
            'image_update': bool(app.get('image_updates_available'))
        })
    summaries.sort(key=lambda app: app['name'].lower())
    return summaries


def summarize_datasets(datasets):
    """Group the datasets directly under each pool root (pool/media, not pool/media/films) by pool,
    largest first. A dataset's used space already includes everything beneath it."""
    by_pool = {}
    for dataset in datasets:
        identifier = str(dataset.get('id') or '')
        if identifier.count('/') != 1:
            continue
        used = (dataset.get('used') or {}).get('parsed')
        by_pool.setdefault(identifier.split('/')[0], []).append({
            'name': identifier,
            'type': dataset.get('type'),
            'used': used if isinstance(used, int) else None,
            'snapshots_used': _number((dataset.get('usedbysnapshots') or {}).get('parsed')),
            'compress_ratio': _number((dataset.get('compressratio') or {}).get('parsed'))
        })
    for entries in by_pool.values():
        entries.sort(key=lambda entry: -(entry['used'] or 0))
    return by_pool


def summarize_pool(pool, dataset=None, boot=False, datasets=None):
    topology = pool.get('topology') or {}
    disks = []
    for role in ('data', 'special', 'dedup', 'log', 'cache', 'spare'):
        for vdev in topology.get(role) or []:
            disks.extend(_leaf_disks(vdev, role))
    size, allocated, free = pool.get('size'), pool.get('allocated'), pool.get('free')
    used, available = allocated, free
    # The root dataset's used + available is the usable capacity the TrueNAS UI shows; the raw
    # pool numbers ignore the space ZFS keeps in reserve.
    if dataset:
        dataset_used = (dataset.get('used') or {}).get('parsed')
        dataset_available = (dataset.get('available') or {}).get('parsed')
        if isinstance(dataset_used, int) and isinstance(dataset_available, int):
            used, available = dataset_used, dataset_available
    total = used + available if used is not None and available is not None else size
    scan = pool.get('scan') or {}
    return {
        'name': pool.get('name'),
        'boot': boot,
        'status': pool.get('status'),
        'healthy': bool(pool.get('healthy')),
        'warning': bool(pool.get('warning')),
        'status_detail': pool.get('status_detail'),
        'layout': _layout(topology.get('data') or []),
        'total': total,
        'used': used,
        'free': available,
        'percent': round(100.0 * used / total, 1) if total and used is not None else None,
        'fragmentation': _number(pool.get('fragmentation')),
        'datasets': datasets or [],
        'disks': disks,
        'errors': sum(disk['read_errors'] + disk['write_errors'] + disk['checksum_errors'] for disk in disks),
        'scan': {
            'function': scan.get('function'),
            'state': scan.get('state'),
            'percentage': scan.get('percentage'),
            'errors': scan.get('errors'),
            'started_at': _epoch_seconds(scan.get('start_time')),
            'finished_at': _epoch_seconds(scan.get('end_time')),
            'seconds_left': scan.get('total_secs_left')
        } if scan.get('function') or scan.get('state') else None
    }


class TrueNASCollector:
    def __init__(self, config):
        self.url = str(config.get('url') or '').strip()
        self.api_key = (os.environ.get('JELLYDASH_TRUENAS_API_KEY') or str(config.get('api_key') or '')).strip()
        self.show_boot_pool = bool(config.get('show_boot_pool', True))
        self._client = TrueNASClient(self.url, self.api_key, verify_tls=bool(config.get('verify_tls')),
                                     timeout=float(config.get('timeout', 10.0)))
        self._info = None
        self._info_checked = 0.0
        self._temperatures = {}
        self._temperatures_checked = 0.0
        self._datasets = {}
        self._datasets_checked = None
        self._datasets_problem = None
        self._system_update = None
        self._system_update_checked = None
        self._system_update_problem = None
        self._apps = None
        self._apps_checked = None
        self._apps_problem = None

    def _optional(self, problems, method, *params):
        """Extras must not take the pool list down with them: note the refusal and carry on."""
        try:
            return self._client.call(method, *params)
        except RpcError as error:
            problems.append(str(error))
            return None

    def _refresh_datasets(self, pool_names, now):
        """The dataset tree changes slowly and is the largest answer, so it is asked for once a minute.
        A refusal is remembered, so the page keeps saying why the dataset lines are missing."""
        if self._datasets_checked is not None and now - self._datasets_checked < DATASET_REFRESH_SECONDS:
            return
        self._datasets_checked = now
        try:
            datasets = self._client.call('pool.dataset.query', [['pool', 'in', pool_names]],
                                         {'extra': {'properties': DATASET_PROPERTIES}})
        except RpcError as error:
            self._datasets_problem = str(error)
            return
        self._datasets = summarize_datasets(datasets or [])
        self._datasets_problem = None

    def _refresh_system_update(self, now):
        if self._system_update_checked is not None and now - self._system_update_checked < SYSTEM_UPDATE_REFRESH_SECONDS:
            return
        self._system_update_checked = now
        try:
            answer = self._client.call('update.status')
        except RpcError as error:
            # Releases before 25.10 have no update.status; they answer check_available instead.
            try:
                answer = self._client.call('update.check_available')
            except RpcError:
                self._system_update_problem = str(error)
                return
        self._system_update = summarize_system_update(answer)
        self._system_update_problem = None if self._system_update else 'update.status: unexpected answer'

    def _refresh_apps(self, now):
        if self._apps_checked is not None and now - self._apps_checked < APPS_REFRESH_SECONDS:
            return
        self._apps_checked = now
        try:
            apps = self._client.call('app.query')
        except RpcError as error:
            self._apps_problem = str(error)
            return
        self._apps = summarize_apps(apps)
        self._apps_problem = None

    def collect(self, disk_names=()):
        result = {'available': False, 'error': None, 'problems': [], 'url': redact_url(self.url),
                  'version': None, 'product': None, 'pools': [], 'alerts': [], 'temperatures': {},
                  'system_update': None, 'apps': None}
        if not self.api_key:
            result['error'] = 'no API key: set truenas.api_key in the config or JELLYDASH_TRUENAS_API_KEY'
            return result
        problems = result['problems']
        try:
            now = time.monotonic()
            if self._info is None or now - self._info_checked > SYSTEM_INFO_REFRESH_SECONDS:
                self._info = self._optional(problems, 'system.info') or self._info
                self._info_checked = now
            pools = self._client.call('pool.query')
            names = [pool.get('name') for pool in pools]
            datasets = self._optional(problems, 'pool.dataset.query', [['id', 'in', names]],
                                      {'extra': {'retrieve_children': False, 'properties': ['used', 'available']}})
            dataset_by_name = {dataset.get('id'): dataset for dataset in datasets or []}
            self._refresh_datasets(names, now)
            if self._datasets_problem:
                problems.append(self._datasets_problem)
            result['pools'] = [summarize_pool(pool, dataset_by_name.get(pool.get('name')),
                                              datasets=self._datasets.get(pool.get('name')))
                               for pool in pools]
            if self.show_boot_pool:
                boot_pool = self._optional(problems, 'boot.get_state')
                if boot_pool:
                    result['pools'].append(summarize_pool(boot_pool, boot=True))
            alerts = self._optional(problems, 'alert.list') or []
            self._refresh_system_update(now)
            self._refresh_apps(now)
            problems.extend(problem for problem in (self._system_update_problem, self._apps_problem) if problem)
            wanted = sorted({name for name in disk_names if name} |
                            {disk['name'] for pool in result['pools'] for disk in pool['disks'] if disk['name']})
            if wanted and now - self._temperatures_checked > TEMPERATURE_REFRESH_SECONDS:
                temperatures = self._optional(problems, 'disk.temperatures', wanted)
                if isinstance(temperatures, dict):
                    self._temperatures = {name: value for name, value in temperatures.items()
                                          if isinstance(value, (int, float)) and not isinstance(value, bool)}
                    self._temperatures_checked = now
        except (RpcError, OSError) as error:
            result['error'] = str(error)
            return result
        info = self._info or {}
        result['version'] = info.get('version')
        result['product'] = info.get('system_product')
        result['temperatures'] = dict(self._temperatures)
        result['system_update'] = dict(self._system_update) if self._system_update else None
        result['apps'] = [dict(app) for app in self._apps] if self._apps is not None else None
        for alert in alerts:
            if alert.get('dismissed'):
                continue
            result['alerts'].append({
                'level': str(alert.get('level') or 'INFO').upper(),
                'klass': alert.get('klass'),
                'text': _plain_text(alert.get('formatted') or alert.get('text') or ''),
                'at': _epoch_seconds(alert.get('last_occurrence')) or _epoch_seconds(alert.get('datetime'))
            })
        result['alerts'].sort(key=lambda alert: (ALERT_LEVEL_ORDER.index(alert['level'])
                                                 if alert['level'] in ALERT_LEVEL_ORDER else len(ALERT_LEVEL_ORDER),
                                                 -(alert['at'] or 0)))
        result['available'] = True
        return result
