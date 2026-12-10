"""CPU share per container, read from its cgroup.

The cgroup counter keeps the time of processes that have already exited, so a burst of
short-lived children (a media scan running one ffprobe per file) is counted even though no
process sample ever catches them.
"""

import glob
import os
import re
import time

from ..util import read_text

# The host's view first: with a private cgroup namespace the container's own /sys/fs/cgroup shows only itself.
CGROUP_ROOTS = ('/proc/1/root/sys/fs/cgroup', '/sys/fs/cgroup')
# Docker's systemd and cgroupfs drivers, cgroup v2.
CONTAINER_PATTERNS = ('system.slice/docker-*.scope', 'docker/*')
CONTAINER_ID_PATTERN = re.compile(r'[0-9a-f]{64}')


class ContainerCpuCollector:
    def __init__(self, cgroup_roots=CGROUP_ROOTS):
        self.cgroup_roots = cgroup_roots
        self._previous = {}
        self._previous_time = None
        # Container id to CPU percent of the whole machine over the last sample, like the process list.
        self.last_usage = {}

    def _container_directories(self):
        for root in self.cgroup_roots:
            directories = [directory for pattern in CONTAINER_PATTERNS
                           for directory in glob.glob(os.path.join(root, pattern))]
            if directories:
                return directories
        return []

    @staticmethod
    def _usage_microseconds(directory):
        for line in (read_text(os.path.join(directory, 'cpu.stat'), '') or '').splitlines():
            name, _, value = line.partition(' ')
            if name == 'usage_usec' and value.strip().isdigit():
                return int(value)
        return None

    def collect(self):
        now = time.monotonic()
        elapsed = (now - self._previous_time) if self._previous_time else None
        cpu_count = os.cpu_count() or 1
        current = {}
        usage = {}
        for directory in self._container_directories():
            match = CONTAINER_ID_PATTERN.search(os.path.basename(directory))
            microseconds = self._usage_microseconds(directory) if match else None
            if microseconds is None:
                continue
            container_id = match.group(0)
            current[container_id] = microseconds
            previous_microseconds = self._previous.get(container_id)
            if elapsed and previous_microseconds is not None:
                share = 100.0 * (microseconds - previous_microseconds) / 1_000_000 / elapsed / cpu_count
                usage[container_id] = max(share, 0.0)
        self._previous = current
        self._previous_time = now
        self.last_usage = usage
        return usage
