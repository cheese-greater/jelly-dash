"""ZFS ARC statistics, read from the kernel's kstat file (no API call needed)."""

from ..util import read_text

ARCSTATS_PATH = '/proc/spl/kstat/zfs/arcstats'


def read_arcstats():
    """Return the ARC counters as {name: integer}; empty when ZFS is not loaded."""
    counters = {}
    for line in (read_text(ARCSTATS_PATH, '') or '').splitlines():
        fields = line.split()
        if len(fields) == 3 and fields[2].isdigit():
            counters[fields[0]] = int(fields[2])
    return counters


def _percent(part, whole):
    return round(100.0 * part / whole, 1) if whole > 0 else None


class ArcCollector:
    def __init__(self):
        self._previous_hits = None
        self._previous_misses = None

    def collect(self):
        counters = read_arcstats()
        if 'size' not in counters:
            return {'arc': {'available': False}}
        hits, misses = counters.get('hits', 0), counters.get('misses', 0)
        recent_hit_percent = None
        if self._previous_hits is not None and hits >= self._previous_hits and misses >= self._previous_misses:
            recent_hits = hits - self._previous_hits
            recent_hit_percent = _percent(recent_hits, recent_hits + misses - self._previous_misses)
        self._previous_hits, self._previous_misses = hits, misses
        return {'arc': {
            'available': True,
            'size': counters['size'],
            'target': counters.get('c'),
            'min': counters.get('c_min'),
            'max': counters.get('c_max'),
            'mru_size': counters.get('mru_size'),
            'mfu_size': counters.get('mfu_size'),
            # None while nothing was read since the last sample (an idle NAS has no accesses to rate).
            'hit_percent': recent_hit_percent,
            'hit_percent_since_boot': _percent(hits, hits + misses),
            'l2_size': counters.get('l2_size') or None
        }}
