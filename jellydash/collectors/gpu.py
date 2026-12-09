"""Integrated GPU load, from the per-client engine times the kernel publishes in /proc/<pid>/fdinfo.

Every process holding a DRM file descriptor (Jellyfin's ffmpeg while it transcodes) gets
drm-engine-<class> counters there: nanoseconds that client has kept an engine busy. The rise
between two samples is the load, per engine and per process. No intel_gpu_top is needed, just
a kernel of 5.19 or newer and a view of the host's processes.
"""

import glob
import os
import re
import time

from ..util import read_int, read_text

DRM_ROOT = '/sys/class/drm'
CARD_PATTERN = re.compile(r'^card\d+$')
PREFERRED_DRIVERS = ('i915', 'xe')
# Finding which processes hold the GPU means reading every fd link on the box, so it happens
# rarely; the counters of the fds found are then read on every sample.
DISCOVERY_SECONDS = 10.0
# The i915 frequency files moved under gt/gt0 in newer kernels.
FREQUENCY_FILES = {
    'freq_mhz': ('gt_act_freq_mhz', 'gt/gt0/rps_act_freq_mhz'),
    'freq_max_mhz': ('gt_max_freq_mhz', 'gt/gt0/rps_max_freq_mhz')
}
MAX_CLIENTS = 3


class GpuCollector:
    def __init__(self):
        self._card = self._find_card()
        self._descriptors = []
        self._discovered_at = None
        self._previous = {}
        self._previous_time = None

    @staticmethod
    def _find_card():
        cards = []
        try:
            entries = sorted(os.listdir(DRM_ROOT))
        except OSError:
            return None
        for entry in entries:
            if not CARD_PATTERN.match(entry):
                continue
            device_path = os.path.realpath(os.path.join(DRM_ROOT, entry, 'device'))
            driver = os.path.basename(os.path.realpath(os.path.join(device_path, 'driver')))
            cards.append({'driver': driver, 'path': os.path.join(DRM_ROOT, entry),
                          'pci_address': os.path.basename(device_path)})
        cards.sort(key=lambda card: card['driver'] not in PREFERRED_DRIVERS)
        return cards[0] if cards else None

    def _discover(self):
        descriptors = []
        for fd_directory in glob.glob('/proc/[0-9]*/fd'):
            try:
                names = os.listdir(fd_directory)
            except OSError:
                continue
            pid = int(fd_directory.split('/')[2])
            for name in names:
                try:
                    target = os.readlink(f'{fd_directory}/{name}')
                except OSError:
                    continue
                if target.startswith('/dev/dri/'):
                    descriptors.append((pid, name))
        self._descriptors = descriptors

    def _read_clients(self):
        """Return {client id: (pid, {engine: busy nanoseconds}, {engine: capacity})} for the chosen card."""
        clients = {}
        for pid, descriptor in self._descriptors:
            fields = {}
            for line in (read_text(f'/proc/{pid}/fdinfo/{descriptor}', '') or '').splitlines():
                key, _, value = line.partition(':')
                if key.startswith('drm-'):
                    fields[key] = value.strip()
            # A recycled fd number may no longer be a DRM file, and other cards are not this one.
            if fields.get('drm-pdev') != self._card['pci_address'] or 'drm-client-id' not in fields:
                continue
            engines = {}
            capacities = {}
            for key, value in fields.items():
                if key.startswith('drm-engine-capacity-'):
                    capacities[key[len('drm-engine-capacity-'):]] = max(int(value), 1)
                elif key.startswith('drm-engine-'):
                    engines[key[len('drm-engine-'):]] = int(value.split()[0])
            # The same client shows up once per duplicated or inherited fd; count it once.
            clients.setdefault(fields['drm-client-id'], (pid, engines, capacities))
        return clients

    def collect(self):
        if not self._card:
            return {'available': False}
        now = time.monotonic()
        if self._discovered_at is None or now - self._discovered_at >= DISCOVERY_SECONDS:
            self._discover()
            self._discovered_at = now
        clients = self._read_clients()
        elapsed_nanoseconds = (now - self._previous_time) * 1e9 if self._previous_time else None
        engine_totals = {}
        process_totals = {}
        for client_id, (pid, engines, capacities) in clients.items():
            previous = self._previous.get(client_id)
            for engine, busy in engines.items():
                engine_totals.setdefault(engine, 0.0)
                if not elapsed_nanoseconds or previous is None or engine not in previous[1]:
                    continue
                share = 100.0 * max(busy - previous[1][engine], 0) / elapsed_nanoseconds / capacities.get(engine, 1)
                engine_totals[engine] += share
                process_totals[pid] = process_totals.get(pid, 0.0) + share
        self._previous = clients
        self._previous_time = now
        engines = {engine: round(min(share, 100.0), 1) for engine, share in engine_totals.items()}
        busiest = sorted(((share, pid) for pid, share in process_totals.items() if share >= 0.1), reverse=True)
        result = {
            'available': True,
            'driver': self._card['driver'],
            'busy_percent': max(engines.values(), default=0.0),
            'engines': engines,
            'clients': [{'pid': pid, 'name': read_text(f'/proc/{pid}/comm', '?'), 'percent': round(min(share, 100.0), 1)}
                        for share, pid in busiest[:MAX_CLIENTS]],
            'client_count': len(clients)
        }
        for key, candidates in FREQUENCY_FILES.items():
            result[key] = next((value for value in (read_int(os.path.join(self._card['path'], candidate))
                                                    for candidate in candidates) if value is not None), None)
        return result
