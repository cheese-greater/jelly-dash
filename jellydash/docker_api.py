"""Docker Engine API over the unix socket, so no docker CLI is needed (a plain python image has none)."""

import fnmatch
import http.client
import json
import os
import socket
import struct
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
        """Turn a container name or a glob such as 'ix-tailscale-*' into an existing container name."""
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

    def exec(self, name, command, timeout=8.0):
        """Run a command inside a container; return (exit_code, stdout, stderr)."""
        resolved = self.resolve(name)
        if not resolved:
            raise OSError(f'no container matches {name}')
        status, created = self._json('POST', f'/containers/{quote(resolved, safe="")}/exec',
                                     {'AttachStdout': True, 'AttachStderr': True, 'Tty': False, 'Cmd': list(command)})
        if status != 201 or not isinstance(created, dict) or not created.get('Id'):
            message = created.get('message') if isinstance(created, dict) else None
            raise OSError(f'docker exec in {resolved} refused: {message or f"HTTP {status}"}')
        exec_id = created['Id']
        status, raw = self._request('POST', f'/exec/{exec_id}/start', {'Detach': False, 'Tty': False}, timeout)
        if status != 200:
            raise OSError(f'docker exec in {resolved} failed to start: HTTP {status}')
        streams = {1: bytearray(), 2: bytearray()}
        offset = 0
        # Without a TTY the output is multiplexed: an 8-byte header (stream, 3 x zero, length) per chunk.
        while offset + 8 <= len(raw):
            stream, length = raw[offset], struct.unpack('>I', raw[offset + 4:offset + 8])[0]
            streams.setdefault(stream, bytearray()).extend(raw[offset + 8:offset + 8 + length])
            offset += 8 + length
        _, state = self._json('GET', f'/exec/{exec_id}/json')
        exit_code = state.get('ExitCode') if isinstance(state, dict) else None
        return exit_code, streams[1].decode('utf-8', errors='replace'), streams[2].decode('utf-8', errors='replace')
