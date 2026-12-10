"""Critical temperature alerts: one record per excursion, with what the NAS was doing when it began.

A sensor opens an alert when it reaches its critical temperature and closes it once it has
cooled by clear_margin_c. Crossing again within merge_minutes of the last excursion extends the
same alert instead of adding one, so a sensor hovering at its limit cannot flood the list.
Alerts are kept for retention_days, at most max_alerts of them, and survive a restart in a
small JSON file.
"""

import json
import os
import threading
import time

from .collectors.containers import CONTAINER_ID_PATTERN, ContainerCpuCollector

SAVE_INTERVAL_SECONDS = 60.0
MAX_CONSUMERS = 8
MEBIBYTE = 1024 * 1024


class TemperatureAlerts:
    def __init__(self, alerts_config, docker):
        self.enabled = bool(alerts_config.get('enabled', True))
        self.cpu_critical = float(alerts_config.get('cpu_critical_c', 90))
        self.hdd_critical = float(alerts_config.get('hdd_critical_c', 55))
        self.ssd_critical = float(alerts_config.get('ssd_critical_c', 70))
        self.nvme_critical = float(alerts_config.get('nvme_critical_c', 75))
        self.clear_margin = float(alerts_config.get('clear_margin_c', 5))
        self.merge_seconds = float(alerts_config.get('merge_minutes', 30)) * 60.0
        self.retention_seconds = float(alerts_config.get('retention_days', 5)) * 86400.0
        self.max_alerts = max(int(alerts_config.get('max_alerts', 50)), 1)
        self.busy_cpu_percent = float(alerts_config.get('busy_cpu_percent', 5))
        self.busy_disk_rate = float(alerts_config.get('busy_disk_mib_per_second', 5)) * MEBIBYTE
        self.state_file = str(alerts_config.get('state_file') or '')
        self.docker = docker
        self.container_cpu = ContainerCpuCollector()
        self.error = None
        self._alerts = []
        self._next_id = 1
        self._unsaved = False
        self._saved_at = 0.0
        self._primed = False
        self._lock = threading.Lock()
        self._load()

    # ---------- persistence ----------

    def _load(self):
        if not self.state_file:
            return
        try:
            with open(self.state_file, 'r', encoding='utf-8') as handle:
                stored = json.load(handle)
        except FileNotFoundError:
            return
        except (OSError, ValueError) as error:
            self.error = f'could not read {self.state_file}: {error}'
            return
        alerts = stored.get('alerts') if isinstance(stored, dict) else None
        for alert in alerts if isinstance(alerts, list) else []:
            if not isinstance(alert, dict) or 'sensor' not in alert or 'started_at' not in alert:
                continue
            # Whatever was still hot when the dashboard stopped ended, as far as it can tell, when it was last seen.
            if alert.get('ended_at') is None:
                alert['ended_at'] = alert.get('last_seen_at') or alert['started_at']
            self._alerts.append(alert)
        self._next_id = max((int(alert.get('id', 0)) for alert in self._alerts), default=0) + 1
        self._prune(time.time())

    def _save(self, now):
        self._unsaved = False
        self._saved_at = now
        if not self.state_file:
            return
        temporary_path = f'{self.state_file}.tmp'
        try:
            with open(temporary_path, 'w', encoding='utf-8') as handle:
                json.dump({'alerts': self._alerts}, handle)
            os.replace(temporary_path, self.state_file)
            self.error = None
        except OSError as error:
            self.error = f'alerts are kept in memory only, {self.state_file} is not writable: {error}'

    def _prune(self, now):
        kept = [alert for alert in self._alerts
                if alert['ended_at'] is None or now - alert['ended_at'] <= self.retention_seconds]
        # Too full: the oldest finished alerts go first, an excursion still in progress never does.
        kept.sort(key=lambda alert: (alert['ended_at'] is None, alert['started_at']))
        kept = kept[-self.max_alerts:]
        if len(kept) != len(self._alerts):
            self._unsaved = True
        self._alerts = kept

    # ---------- sensors ----------

    def _disk_critical(self, device):
        if device.get('rotational'):
            return self.hdd_critical
        return self.nvme_critical if device.get('transport') == 'nvme' else self.ssd_critical

    def _sensors(self, cpu, disks, router):
        sensors = []
        if cpu.get('temp_c') is not None:
            sensors.append({'sensor': 'cpu', 'label': 'CPU', 'temp_c': cpu['temp_c'], 'critical_c': self.cpu_critical})
        for name, device in sorted((disks.get('devices') or {}).items()):
            if device.get('temp_c') is not None:
                sensors.append({'sensor': f'disk:{name}', 'label': f'disk {name}', 'temp_c': device['temp_c'],
                                'critical_c': self._disk_critical(device)})
        for sensor in (router.get('sensors') or []) if router.get('available') else []:
            # The router reports its own limits; a sensor without one has nothing to be critical against.
            if sensor.get('temp_c') is not None and sensor.get('crit_c'):
                sensors.append({'sensor': f"router:{sensor['name']}", 'label': sensor.get('label') or sensor['name'],
                                'temp_c': sensor['temp_c'], 'critical_c': sensor['crit_c']})
        return sensors

    # ---------- what was running ----------

    def _container_apps(self):
        """Map container id to app name. TrueNAS apps are compose projects named ix-<app>."""
        apps = {}
        if not self.docker or not self.docker.available():
            return apps
        try:
            containers = self.docker.containers()
        except OSError:
            return apps
        for container in containers:
            project = (container.get('Labels') or {}).get('com.docker.compose.project')
            names = container.get('Names') or []
            name = project or (names[0].lstrip('/') if names else container.get('Id', '')[:12])
            apps[container.get('Id')] = name[3:] if name.startswith('ix-') else name
        return apps

    @staticmethod
    def _container_id(pid):
        try:
            with open(f'/proc/{pid}/cgroup', 'r', encoding='utf-8', errors='replace') as handle:
                match = CONTAINER_ID_PATTERN.search(handle.read())
        except OSError:
            return None
        return match.group(0) if match else None

    def _consumers(self, process_usage):
        """CPU and memory per app, and per process name for whatever runs outside the apps.

        An app's CPU comes from its containers' cgroups where those can be read, because that also
        counts children too short-lived to appear in a process sample; otherwise its processes are summed.
        """
        container_shares = self.container_cpu.last_usage
        any_busy = bool(container_shares) or any(process['cpu'] > 0 for process in process_usage)
        apps = self._container_apps() if any_busy else {}
        totals = {}

        def total_for(kind, name):
            return totals.setdefault((kind, name), {'kind': kind, 'name': name, 'cpu': 0.0, 'mem': 0})

        for container_id, share in container_shares.items():
            if container_id in apps:
                total_for('app', apps[container_id])['cpu'] += share
        for process in process_usage:
            if process['cpu'] <= 0 and not container_shares:
                continue
            container_id = self._container_id(process['pid']) if apps else None
            app = apps.get(container_id)
            if app and container_id in container_shares:
                total_for('app', app)['mem'] += process['mem']
            elif process['cpu'] > 0:
                total = total_for('app', app) if app else total_for('process', process['name'])
                total['cpu'] += process['cpu']
                total['mem'] += process['mem']
        consumers = [dict(total, cpu=round(total['cpu'], 1)) for total in totals.values()
                     if total['cpu'] >= self.busy_cpu_percent]
        consumers.sort(key=lambda consumer: consumer['cpu'], reverse=True)
        return consumers[:MAX_CONSUMERS]

    def _context(self, cpu, memory, disks, process_usage, gpu):
        busy_disks = []
        for name, device in sorted((disks.get('devices') or {}).items()):
            read_rate = device.get('read_rate') or 0
            write_rate = device.get('write_rate') or 0
            if max(read_rate, write_rate) >= self.busy_disk_rate:
                busy_disks.append({'name': name, 'read_rate': round(read_rate), 'write_rate': round(write_rate),
                                   'utilization': device.get('utilization'), 'temp_c': device.get('temp_c')})
        busy_disks.sort(key=lambda disk: disk['write_rate'], reverse=True)
        return {
            'cpu_percent': cpu.get('total'),
            'cpu_temp_c': cpu.get('temp_c'),
            'load': (cpu.get('load') or [None])[0],
            'fan_rpm': cpu.get('fan_rpm'),
            'mem_percent': memory.get('percent'),
            'gpu': ({'busy_percent': gpu.get('busy_percent'), 'engines': gpu.get('engines') or {},
                     'clients': gpu.get('clients') or []} if gpu.get('available') else None),
            'consumers': self._consumers(process_usage),
            'disks': busy_disks
        }

    # ---------- the excursion state machine ----------

    def observe(self, cpu, memory, disks, router, process_usage, gpu=None):
        """Feed one sample. Cheap (one small file per container) unless a sensor has just gone critical."""
        if not self.enabled:
            return
        self.container_cpu.collect()
        if not self._primed:
            # CPU shares and disk rates are differences between two samples, so the first one has none to record.
            self._primed = True
            return
        with self._lock:
            self._observe(cpu, memory, disks, router, process_usage, gpu or {})

    def _observe(self, cpu, memory, disks, router, process_usage, gpu):
        now = time.time()
        active = {alert['sensor']: alert for alert in self._alerts if alert['ended_at'] is None}
        seen = set()
        context = None
        for sensor in self._sensors(cpu, disks, router):
            seen.add(sensor['sensor'])
            temperature = sensor['temp_c']
            alert = active.get(sensor['sensor'])
            if alert:
                alert['last_seen_at'] = now
                if temperature > alert['peak_c']:
                    alert['peak_c'] = temperature
                    alert['peak_at'] = now
                    self._unsaved = True
                if temperature <= alert['critical_c'] - self.clear_margin:
                    alert['ended_at'] = now
                    self._save(now)
                continue
            if temperature < sensor['critical_c']:
                continue
            recent = next((candidate for candidate in reversed(self._alerts)
                           if candidate['sensor'] == sensor['sensor']
                           and now - candidate['ended_at'] <= self.merge_seconds), None)
            if recent:
                recent['ended_at'] = None
                recent['last_seen_at'] = now
                recent['excursions'] = recent.get('excursions', 1) + 1
                if temperature > recent['peak_c']:
                    recent['peak_c'] = temperature
                    recent['peak_at'] = now
            else:
                if context is None:
                    context = self._context(cpu, memory, disks, process_usage, gpu)
                self._alerts.append({
                    'id': self._next_id, 'sensor': sensor['sensor'], 'label': sensor['label'],
                    'critical_c': sensor['critical_c'], 'started_at': now, 'ended_at': None, 'last_seen_at': now,
                    'peak_c': temperature, 'peak_at': now, 'excursions': 1, 'context': context
                })
                self._next_id += 1
                self._prune(now)
            self._save(now)
        # A sensor that stopped reporting (a pulled drive, an unreachable router) cannot stay hot forever.
        for sensor_name, alert in active.items():
            if sensor_name not in seen and alert['ended_at'] is None:
                alert['ended_at'] = alert['last_seen_at']
                self._save(now)
        if now - self._saved_at >= SAVE_INTERVAL_SECONDS:
            self._prune(now)
            if self._unsaved:
                self._save(now)
            self._saved_at = now

    def summary(self):
        """What the dashboard shows: excursions in progress first, then the newest."""
        with self._lock:
            items = [dict(alert) for alert in self._alerts]
        items.sort(key=lambda alert: (alert['ended_at'] is None, alert['started_at']), reverse=True)
        return {
            'enabled': self.enabled,
            'items': items,
            'error': self.error,
            'retention_days': self.retention_seconds / 86400.0,
            'max_alerts': self.max_alerts,
            'merge_minutes': self.merge_seconds / 60.0,
            'busy_cpu_percent': self.busy_cpu_percent,
            'thresholds': {'cpu': self.cpu_critical, 'hdd': self.hdd_critical, 'ssd': self.ssd_critical,
                           'nvme': self.nvme_critical}
        }
