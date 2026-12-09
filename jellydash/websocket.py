"""A minimal WebSocket client (RFC 6455) on the standard library: text frames, ping/pong, TLS."""

import base64
import hashlib
import os
import socket
import ssl
import struct
from urllib.parse import urlsplit

HANDSHAKE_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
MAX_MESSAGE_BYTES = 32 * 1024 * 1024

OPCODE_CONTINUATION = 0x0
OPCODE_TEXT = 0x1
OPCODE_BINARY = 0x2
OPCODE_CLOSE = 0x8
OPCODE_PING = 0x9
OPCODE_PONG = 0xA


class WebSocketError(OSError):
    pass


class WebSocket:
    def __init__(self, url, timeout=10.0, verify_tls=True):
        parts = urlsplit(url)
        if parts.scheme not in ('ws', 'wss'):
            raise WebSocketError(f'unsupported scheme in {url}')
        host = parts.hostname or 'localhost'
        port = parts.port or (443 if parts.scheme == 'wss' else 80)
        path = (parts.path or '/') + (f'?{parts.query}' if parts.query else '')
        connection = socket.create_connection((host, port), timeout=timeout)
        try:
            if parts.scheme == 'wss':
                context = ssl.create_default_context()
                if not verify_tls:
                    context.check_hostname = False
                    context.verify_mode = ssl.CERT_NONE
                connection = context.wrap_socket(connection, server_hostname=host)
            self._socket = connection
            self._reader = connection.makefile('rb')
            self._handshake(host, port, path, default_port=port in (80, 443))
        except BaseException:
            connection.close()
            raise

    def _handshake(self, host, port, path, default_port):
        key = base64.b64encode(os.urandom(16)).decode('ascii')
        host_header = host if default_port else f'{host}:{port}'
        request = (f'GET {path} HTTP/1.1\r\nHost: {host_header}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                   f'Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nUser-Agent: jellydash\r\n\r\n')
        self._socket.sendall(request.encode('ascii'))
        status_line = self._reader.readline(4096).decode('latin-1').strip()
        status_parts = status_line.split(' ', 2)
        if len(status_parts) < 2 or status_parts[1] != '101':
            raise WebSocketError(f'websocket upgrade refused: {status_line or "no reply"}')
        headers = {}
        while True:
            line = self._reader.readline(8192).decode('latin-1')
            if line in ('\r\n', '\n', ''):
                break
            name, _, value = line.partition(':')
            headers[name.strip().lower()] = value.strip()
        expected = base64.b64encode(hashlib.sha1((key + HANDSHAKE_GUID).encode('ascii')).digest()).decode('ascii')
        if headers.get('sec-websocket-accept') != expected:
            raise WebSocketError('websocket upgrade failed: bad Sec-WebSocket-Accept')

    def settimeout(self, timeout):
        self._socket.settimeout(timeout)

    def _send_frame(self, opcode, payload):
        length = len(payload)
        header = bytes([0x80 | opcode])
        if length < 126:
            header += bytes([0x80 | length])
        elif length < 65536:
            header += bytes([0x80 | 126]) + struct.pack('>H', length)
        else:
            header += bytes([0x80 | 127]) + struct.pack('>Q', length)
        mask = os.urandom(4)
        repeated_mask = (mask * (length // 4 + 1))[:length]
        masked = (int.from_bytes(payload, 'big') ^ int.from_bytes(repeated_mask, 'big')).to_bytes(length, 'big')
        self._socket.sendall(header + mask + masked)

    def send_text(self, text):
        self._send_frame(OPCODE_TEXT, text.encode('utf-8'))

    def _read_exact(self, count):
        data = self._reader.read(count)
        if data is None or len(data) != count:
            raise WebSocketError('connection closed by the server')
        return data

    def recv_text(self):
        """Return the next complete text message, answering pings along the way."""
        fragments = []
        total = 0
        while True:
            first, second = self._read_exact(2)
            final = bool(first & 0x80)
            opcode = first & 0x0F
            length = second & 0x7F
            if length == 126:
                length = struct.unpack('>H', self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack('>Q', self._read_exact(8))[0]
            mask = self._read_exact(4) if second & 0x80 else None
            total += length
            if total > MAX_MESSAGE_BYTES:
                raise WebSocketError(f'message larger than {MAX_MESSAGE_BYTES} bytes')
            payload = self._read_exact(length) if length else b''
            if mask:
                repeated_mask = (mask * (length // 4 + 1))[:length]
                payload = (int.from_bytes(payload, 'big') ^ int.from_bytes(repeated_mask, 'big')).to_bytes(length, 'big')
            if opcode == OPCODE_PING:
                total -= length
                self._send_frame(OPCODE_PONG, payload)
                continue
            if opcode == OPCODE_PONG:
                total -= length
                continue
            if opcode == OPCODE_CLOSE:
                raise WebSocketError('connection closed by the server')
            if opcode in (OPCODE_TEXT, OPCODE_BINARY, OPCODE_CONTINUATION):
                fragments.append(payload)
                if final:
                    return b''.join(fragments).decode('utf-8', errors='replace')

    def close(self):
        try:
            self._send_frame(OPCODE_CLOSE, b'')
        except OSError:
            pass
        for closable in (self._reader, self._socket):
            try:
                closable.close()
            except OSError:
                pass
