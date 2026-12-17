"""Router temperature sensors, fan speed and WireGuard peers, read from a small JSON endpoint on the router.

Expected shape: {"sensors": [{"name": "cpu_thermal", "c": 54.3, "crit": null}, ...], "fan_pct": 31,
                 "wireguard": <output of deploy/router/jellydash-wireguard>,
                 "release": {"distribution": "OpenWrt", "version": "24.10.2", "revision": "r28739", "target": "mediatek/filogic"},
                 "packages": <output of deploy/router/jellydash-packages>}
"""

import ipaddress
import json
import ssl
import time
import urllib.error
import urllib.request

from ..util import redact_url


# WireGuard rejects a session's keys 180 s after its last handshake, so a peer without a
# handshake that recent has no working tunnel.
ACTIVE_HANDSHAKE_SECONDS = 180


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _wireguard(payload):
    """Normalise the router's "wireguard" object; handshake times move onto this host's clock.
    Only the fields named here are kept, so nothing else the router sends (a key, should a router
    script ever include one) reaches the page."""
    if not isinstance(payload, dict):
        return {'available': False}
    now = time.time()
    router_now = _number(payload.get('now')) or now
    interfaces = [{'name': str(interface.get('name') or '?'), 'listen_port': _number(interface.get('listen_port'))}
                  for interface in payload.get('interfaces') or [] if isinstance(interface, dict)]
    peers = []
    for peer in payload.get('peers') or []:
        if not isinstance(peer, dict):
            continue
        handshake = _number(peer.get('latest_handshake'))
        handshake_at = handshake + (now - router_now) if handshake else None
        allowed_ips = str(peer.get('allowed_ips') or '').replace(',', ' ').split()
        peers.append({
            'interface': str(peer.get('interface') or ''),
            'name': str(peer.get('name') or '') or (allowed_ips[0] if allowed_ips else '?'),
            'endpoint': str(peer.get('endpoint') or '') or None,
            'allowed_ips': allowed_ips,
            'handshake_at': handshake_at,
            'online': handshake_at is not None and now - handshake_at < ACTIVE_HANDSHAKE_SECONDS,
            'rx_bytes': _number(peer.get('rx_bytes')) or 0,
            'tx_bytes': _number(peer.get('tx_bytes')) or 0
        })
    peers.sort(key=lambda peer: (not peer['online'], peer['name'].lower()))
    return {'available': True, 'interfaces': interfaces, 'peers': peers,
            'peers_online': sum(1 for peer in peers if peer['online']), 'peers_total': len(peers)}


def _release(payload):
    """The router's firmware release, for the updates box; only these fields are kept."""
    if not isinstance(payload, dict) or not payload.get('version'):
        return None
    return {key: str(payload.get(key) or '') or None for key in ('distribution', 'version', 'revision', 'target')}


PACKAGES_SHOWN_MAX = 200


def _packages(payload):
    """Upgradable packages as the router's cron job last found them; only these fields are kept."""
    if not isinstance(payload, dict):
        return None
    upgradable = [{key: str(package.get(key) or '') or None for key in ('name', 'current', 'latest')}
                  for package in payload.get('upgradable') or [] if isinstance(package, dict) and package.get('name')]
    return {'manager': str(payload.get('manager') or '') or None, 'checked_at': _number(payload.get('checked')),
            'error': str(payload.get('error') or '') or None, 'count': len(upgradable),
            'upgradable': upgradable[:PACKAGES_SHOWN_MAX]}


def find_wireguard_peer(router, ip_address):
    """The WireGuard peer whose allowed IPs contain ip_address, or None."""
    wireguard = (router or {}).get('wireguard') or {}
    if not wireguard.get('available') or not ip_address:
        return None
    try:
        address = ipaddress.ip_address(ip_address)
    except ValueError:
        return None
    for peer in wireguard.get('peers', []):
        for allowed in peer.get('allowed_ips', []):
            try:
                network = ipaddress.ip_network(allowed, strict=False)
            except ValueError:
                continue
            # A catch-all 0.0.0.0/0 (a site-to-site peer) says nothing about who is viewing.
            if network.prefixlen and address in network:
                return peer
    return None


class RouterCollector:
    def __init__(self, config):
        self.url = str(config.get('url') or '').strip()
        self.timeout = float(config.get('timeout', 4.0))
        self.labels = dict(config.get('labels') or {})
        # Routers serve a self-signed certificate, so verification is off unless asked for.
        self._tls_context = None if config.get('verify_tls') else ssl._create_unverified_context()

    def collect(self):
        if not self.url:
            return {'enabled': False}
        result = {'enabled': True, 'available': False, 'url': redact_url(self.url), 'sensors': [], 'fan_pct': None,
                  'latency_ms': None, 'error': None, 'wireguard': {'available': False}, 'release': None,
                  'packages': None}
        request = urllib.request.Request(self.url, headers={'User-Agent': 'jellydash'})
        started = time.monotonic()
        try:
            with urllib.request.urlopen(request, timeout=self.timeout, context=self._tls_context) as response:
                payload = json.loads(response.read(65536).decode('utf-8', errors='replace'))
        except urllib.error.HTTPError as error:
            result['error'] = f'HTTP {error.code}'
            return result
        except (urllib.error.URLError, OSError) as error:
            result['error'] = str(getattr(error, 'reason', None) or error)
            return result
        except ValueError as error:
            result['error'] = f'bad JSON from router: {error}'
            return result
        if not isinstance(payload, dict):
            result['error'] = 'bad JSON from router: expected an object'
            return result
        result['latency_ms'] = round((time.monotonic() - started) * 1000, 1)
        for sensor in payload.get('sensors') or []:
            if not isinstance(sensor, dict):
                continue
            temperature = _number(sensor.get('c'))
            if temperature is None:
                continue
            name = str(sensor.get('name') or '?')
            result['sensors'].append({'name': name, 'label': str(self.labels.get(name) or name),
                                      'temp_c': temperature, 'crit_c': _number(sensor.get('crit'))})
        result['fan_pct'] = _number(payload.get('fan_pct'))
        result['wireguard'] = _wireguard(payload.get('wireguard'))
        result['release'] = _release(payload.get('release'))
        result['packages'] = _packages(payload.get('packages'))
        result['available'] = True
        return result
