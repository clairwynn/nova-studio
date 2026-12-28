"""Strict, bounded JSONL shared by CLI telemetry and control parsing."""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path
import threading
from typing import TextIO

PREFIX = "__STELAXIS_TELEMETRY__ "
LINE_LIMIT = 64 * 1024
_FORBIDDEN = {"prototype", "constructor", "__proto__"}
_LOCK = threading.Lock()


def wire_path(file: Path, run: Path) -> str:
    """Keep host paths private on Windows, without relaxing the POSIX wire contract."""
    path = "/" + file.relative_to(run).as_posix() if file.drive else file.as_posix()
    if len(path) > 1024 or any(c in path for c in ("\0", "\r", "\n", "\\")):
        raise ValueError("invalid telemetry path")
    return path


def validate(value, depth: int = 0) -> None:
    if depth > 6:
        raise ValueError("JSON too deep")
    if isinstance(value, dict):
        for key, nested in value.items():
            if not isinstance(key, str) or key in _FORBIDDEN:
                raise ValueError("invalid JSON key")
            validate(nested, depth + 1)
    elif isinstance(value, (list, tuple)):
        for item in value:
            validate(item, depth + 1)
    elif isinstance(value, float) and not math.isfinite(value):
        raise ValueError("nonfinite JSON number")


def _object(pairs: list[tuple]) -> dict:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON key")
    return result


def parse_command(data: bytes) -> dict:
    if not 0 < len(data) <= LINE_LIMIT:
        raise ValueError("invalid command length")
    payload = json.loads(data.decode("utf-8"), object_pairs_hook=_object)
    if not isinstance(payload, dict):
        raise ValueError("expected command object")
    validate(payload)
    return payload


class Telemetry:
    def __init__(self, stream: TextIO | None = None):
        self.stream = stream if stream is not None else sys.stdout

    def emit(self, **event) -> None:
        validate(event)
        text = PREFIX + json.dumps(event, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
        if len(text.encode("utf-8")) > LINE_LIMIT:
            raise ValueError("telemetry record exceeds 64 KiB")
        with _LOCK:
            self.stream.write(text)
            self.stream.flush()
