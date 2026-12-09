"""Power: the UPS, read from the NAS's own UPS service through NUT (Network UPS Tools)."""

from .nut import nut_status


class PowerCollector:
    def __init__(self, ups_config):
        self.config = ups_config

    def collect(self):
        ups = self.ups()
        if ups.get('on_battery') is True:
            source = 'battery'
        elif ups.get('on_battery') is False:
            source = 'external'
        else:
            source = 'unknown'
        # With the UPS switched off in the config there is nothing to show, so the box hides.
        return {'present': bool(ups.get('source')), 'source': source, 'ups': ups}

    def ups(self):
        if str(self.config.get('source', 'nut')).lower() == 'none':
            return {'available': False, 'source': None, 'detail': 'disabled in config'}
        host = self.config.get('nut_host') or 'localhost'
        port = int(self.config.get('nut_port') or 3493)
        try:
            return nut_status(host, port, self.config.get('nut_ups') or '',
                              username=self.config.get('nut_username') or '',
                              password=self.config.get('nut_password') or '')
        except (OSError, ValueError) as error:
            reason = getattr(error, 'strerror', None) or str(error)
            return {'available': False, 'source': 'nut', 'detail': f'upsd {host}:{port}: {reason}'}
