#!/usr/bin/env python3
"""Nova Studio 2.0: lightweight stdio-multiplexed TCP proxy bridge inside WSL2.

Listens on 127.0.0.1:<ephemeral> inside WSL2 and tunnels every accepted TCP stream
over binary-framed stdin/stdout to the Windows Node.js host, which forwards to the
Windows-side local proxy (e.g. Clash/Mihomo/v2rayN on 127.0.0.1:7890).
Requires zero Windows Firewall rules, zero Clash Allow-LAN, and zero .wslconfig edits.
"""

from __future__ import annotations

import os
import socket
import struct
import sys
import threading

MAGIC = b"NVBR"
FRAME_READY = 0
FRAME_OPEN = 1
FRAME_DATA = 2
FRAME_CLOSE = 3
HEADER_STRUCT = struct.Struct("!BII")
CHUNK_SIZE = 32768

_PROTO_OUT = sys.stdout.buffer
_PROTO_IN = sys.stdin.buffer
# Redirect stray prints away from binary stdout stream
sys.stdout = sys.stderr

_write_lock = threading.Lock()
_conns_lock = threading.Lock()
_conns: dict[int, socket.socket] = {}
_next_conn_id = 1
_shutdown = threading.Event()


def _send_frame(ftype: int, conn_id: int, payload: bytes = b"") -> None:
    hdr = HEADER_STRUCT.pack(ftype, conn_id, len(payload))
    with _write_lock:
        try:
            _PROTO_OUT.write(hdr)
            if payload:
                _PROTO_OUT.write(payload)
            _PROTO_OUT.flush()
        except OSError:
            _shutdown.set()


def _close_conn(conn_id: int, notify_host: bool) -> None:
    with _conns_lock:
        sock = _conns.pop(conn_id, None)
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            sock.close()
        except OSError:
            pass
    if notify_host and not _shutdown.is_set():
        _send_frame(FRAME_CLOSE, conn_id)


def _client_reader(conn_id: int, sock: socket.socket) -> None:
    try:
        while not _shutdown.is_set():
            data = sock.recv(CHUNK_SIZE)
            if not data:
                break
            _send_frame(FRAME_DATA, conn_id, data)
    except OSError:
        pass
    finally:
        _close_conn(conn_id, notify_host=True)


def _accept_loop(server: socket.socket) -> None:
    global _next_conn_id
    while not _shutdown.is_set():
        try:
            client, _addr = server.accept()
        except OSError:
            break
        try:
            client.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        with _conns_lock:
            conn_id = _next_conn_id
            _next_conn_id = 1 if _next_conn_id >= 0x7FFFFFFF else _next_conn_id + 1
            _conns[conn_id] = client
        _send_frame(FRAME_OPEN, conn_id)
        t = threading.Thread(target=_client_reader, args=(conn_id, client), daemon=True)
        t.start()


def _read_exact(n: int) -> bytes | None:
    chunks: list[bytes] = []
    remaining = n
    while remaining > 0:
        part = _PROTO_IN.read(remaining)
        if not part:
            return None
        chunks.append(part)
        remaining -= len(part)
    return b"".join(chunks)


def main() -> int:
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(("127.0.0.1", 0))
    server.listen(64)
    listen_port = server.getsockname()[1]

    accept_thread = threading.Thread(target=_accept_loop, args=(server,), daemon=True)
    accept_thread.start()

    with _write_lock:
        _PROTO_OUT.write(MAGIC + HEADER_STRUCT.pack(FRAME_READY, listen_port, 0))
        _PROTO_OUT.flush()

    try:
        while not _shutdown.is_set():
            hdr = _read_exact(HEADER_STRUCT.size)
            if hdr is None:
                break
            ftype, conn_id, length = HEADER_STRUCT.unpack(hdr)
            payload = _read_exact(length) if length > 0 else b""
            if payload is None:
                break
            if ftype == FRAME_DATA:
                with _conns_lock:
                    sock = _conns.get(conn_id)
                if sock is not None:
                    try:
                        sock.sendall(payload)
                    except OSError:
                        _close_conn(conn_id, notify_host=True)
            elif ftype == FRAME_CLOSE:
                _close_conn(conn_id, notify_host=False)
    finally:
        _shutdown.set()
        try:
            server.close()
        except OSError:
            pass
        with _conns_lock:
            ids = list(_conns.keys())
        for cid in ids:
            _close_conn(cid, notify_host=False)
        os._exit(0)


if __name__ == "__main__":
    sys.exit(main())
