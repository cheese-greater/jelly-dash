"""Docker Engine API over the unix socket, so no docker CLI is needed (a plain python image has none)."""

import fnmatch
import http.client
import json
import os
import socket
from urllib.parse import quote

DEFAULT_SOCKET = '/var/run/docker.sock'


class _UnixConnection(http.client.HTTPConnection):
    def __init__(self, socket_path, timeout):
        super().__init__('localhost', timeout=timeout)
        self._socket_path = socket_path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self._socket_path)


class DockerClient:
    def __init__(self, socket_path=DEFAULT_SOCKET):
        self.socket_path = socket_path or DEFAULT_SOCKET

    def available(self):
        return os.path.exists(self.socket_path)

    def _request(self, method, path, body=None, timeout=8.0):
        """Return (status, raw body). Raises OSError when the daemon cannot be reached."""
        connection = _UnixConnection(self.socket_path, timeout)
        try:
            payload = json.dumps(body).encode('utf-8') if body is not None else None
            headers = {'Content-Type': 'application/json'} if payload is not None else {}
            connection.request(method, path, body=payload, headers=headers)
            response = connection.getresponse()
            return response.status, response.read()
        except http.client.HTTPException as error:
            raise OSError(f'docker API: {error}') from error
        finally:
            connection.close()

    def _json(self, method, path, body=None, timeout=8.0):
        status, raw = self._request(method, path, body, timeout)
        try:
            return status, json.loads(raw) if raw else None
        except ValueError:
            return status, None

    def containers(self):
        """Return the running containers (id, names, labels); empty when the daemon refuses."""
        status, containers = self._json('GET', '/containers/json')
        return containers if status == 200 and isinstance(containers, list) else []

    def resolve(self, name):
        """Turn a container name or a glob such as 'ix-jellyfin-*' into an existing container name."""
        if not any(character in name for character in '*?['):
            return name
        status, containers = self._json('GET', '/containers/json?all=1')
        if status != 200 or not isinstance(containers, list):
            return None
        # Running containers first: an app also leaves exited helpers behind (ix-<app>-permissions-1).
        matches = sorted((container.get('State') != 'running', candidate.lstrip('/'))
                         for container in containers for candidate in container.get('Names') or []
                         if fnmatch.fnmatchcase(candidate.lstrip('/'), name))
        return matches[0][1] if matches else None

    def inspect(self, name):
        """Return the inspect document of a container, or None when it does not exist."""
        resolved = self.resolve(name)
        if not resolved:
            return None
        status, document = self._json('GET', f'/containers/{quote(resolved, safe="")}/json')
        return document if status == 200 and isinstance(document, dict) else None
