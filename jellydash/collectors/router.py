"""Router temperature sensors and fan speed, read from a small JSON endpoint on the router.

Expected shape: {"sensors": [{"name": "cpu_thermal", "c": 54.3, "crit": null}, ...], "fan_pct": 31}
"""

import json
import ssl
import time
import urllib.error
import urllib.request


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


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
        result = {'enabled': True, 'available': False, 'url': self.url, 'sensors': [], 'fan_pct': None,
                  'latency_ms': None, 'error': None}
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
        result['available'] = True
        return result
