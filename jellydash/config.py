"""Configuration loading: defaults merged with an optional TOML file."""

import copy
import os
import sys

DEFAULT_CONFIG = {
    'server': {
        'bind': '0.0.0.0',
        'port': 8585,
        'base_path': '',
        # Where a reverse proxy on the NAS connects from: loopback, and the Docker networks TrueNAS
        # apps get (Nginx Proxy Manager runs as one).
        'trusted_proxies': ['127.0.0.0/8', '::1/128', '172.16.0.0/12'],
        'log_requests': False,
        'sample_interval': 2.0,
        'slow_interval': 10.0,
        'history_points': 180,
        'top_processes': 15
    },
    'ups': {
        'source': 'nut',
        'nut_host': 'localhost',
        'nut_port': 3493,
        'nut_ups': '',
        'nut_username': '',
        'nut_password': ''
    },
    'network': {
        'interfaces': [],
        'hide_prefixes': ['veth', 'br-', 'docker', 'virbr']
    },
    'router': {
        'url': '',
        'verify_tls': False,
        'timeout': 4.0,
        'openwrt_releases_url': 'https://downloads.openwrt.org/.versions.json',
        'labels': {
            'cpu_thermal': 'router CPU',
            'mt7996_phy0.0': 'Wi-Fi 2.4 GHz',
            'mt7996_phy0.1': 'Wi-Fi 5 GHz',
            'mt7996_phy0.2': 'Wi-Fi 6 GHz',
            'sfp1': 'X-ONU-SFPP'
        }
    },
    'disks': {
        'exclude_fstypes': ['squashfs', 'tmpfs', 'devtmpfs', 'overlay', 'iso9660', 'fuse.portal'],
        'exclude_mounts': [],
        'smart': True,
        'smart_interval': 300,
        'smartctl_command': ['nsenter', '-t', '1', '-m', '--', 'smartctl']
    },
    'processes': {
        'show_kernel_threads': False,
        'passwd_file': '/host/etc/passwd'
    },
    'docker': {
        'socket': '/var/run/docker.sock'
    },
    'wireguard': {
        'subnets': []
    },
    'truenas': {
        'url': 'wss://127.0.0.1/api/current',
        'api_key': '',
        'verify_tls': False,
        'timeout': 10.0,
        'show_boot_pool': True
    },
    'alerts': {
        'enabled': True,
        'cpu_critical_c': 90,
        'hdd_critical_c': 55,
        'ssd_critical_c': 70,
        'nvme_critical_c': 75,
        'clear_margin_c': 5,
        'merge_minutes': 30,
        'retention_days': 5,
        'max_alerts': 50,
        'busy_cpu_percent': 5,
        'busy_disk_mib_per_second': 5,
        'state_file': '/data/alerts.json'
    },
    'actions': [],
    'services': [
        {
            'name': 'Jellyfin',
            'app': 'jellyfin',
            'docker': 'ix-jellyfin-*',
            'url': 'http://127.0.0.1:30013/health',
            'version_url': 'http://127.0.0.1:30013/System/Info/Public',
            'version_key': 'Version'
        },
        {
            'name': 'SearXNG',
            'app': 'searxng',
            'docker': 'ix-searxng-*',
            'url': 'http://127.0.0.1:30052/healthz',
            'version_url': 'http://127.0.0.1:30052/config',
            'version_key': 'version'
        },
        {
            'name': 'Nginx Proxy Manager',
            'app': 'nginx-proxy-manager',
            'docker': 'ix-nginx-proxy-manager-*'
        }
    ]
}

CONFIG_SEARCH_PATHS = [
    os.environ.get('JELLYDASH_CONFIG', ''),
    os.path.join(os.getcwd(), 'config.toml')
]


def _merge(base, override):
    """Deep-merge dicts; lists and scalars in override replace the base value."""
    merged = copy.deepcopy(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _merge(merged[key], value)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


def load_config():
    """Return (config, path_used). path_used is None when only defaults apply."""
    for path in CONFIG_SEARCH_PATHS:
        if path and os.path.isfile(path):
            try:
                import tomllib
            except ImportError:
                print(f'config file {path} found but Python {sys.version_info.major}.{sys.version_info.minor} '
                      'lacks tomllib (needs 3.11+); using defaults', file=sys.stderr)
                return copy.deepcopy(DEFAULT_CONFIG), None
            with open(path, 'rb') as handle:
                user_config = tomllib.load(handle)
            return _merge(DEFAULT_CONFIG, user_config), path
    return copy.deepcopy(DEFAULT_CONFIG), None
