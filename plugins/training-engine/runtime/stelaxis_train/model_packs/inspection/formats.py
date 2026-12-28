"""Bounded, read-only metadata parsers. Never execute or unpickle model content."""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

BAD_WEIGHTS = "TRUNCATED_OR_CORRUPT_SAFETENSORS"
HEADER_LIMIT = 32 << 20
CONFIG_LIMIT = 8 << 20
MAX_KEYS = 100_000
SIZES = {
    "BOOL": 1, "I8": 1, "U8": 1, "F8_E4M3": 1, "F8_E5M2": 1, "F8_E4M3FN": 1,
    "F8_E8M0": 1, "I16": 2, "U16": 2, "F16": 2, "BF16": 2,
    "I32": 4, "U32": 4, "F32": 4, "I64": 8, "U64": 8, "F64": 8, "C64": 8,
}


class Rejected(ValueError):
    """Only machine-readable, path-free codes reach the caller."""

    def __init__(self, code: str, missing: str = ""):
        super().__init__(code)
        self.code = code
        self.missing = missing


@dataclass(frozen=True, slots=True)
class Tensor:
    dtype: str
    shape: tuple[int, ...]


@dataclass(slots=True)
class Header:
    tensors: dict[str, Tensor]
    metadata: dict[str, str]
    size: int
    stub: bool


def _unique(pairs: list[tuple]) -> dict:
    result = {}
    for name, value in pairs:
        if name in result:
            raise Rejected("DUPLICATE_JSON_KEY")
        result[name] = value
    return result


def _number(raw: str) -> float:
    value = float(raw)
    if not math.isfinite(value):
        raise Rejected("NONFINITE_CONFIG_VALUE")
    return value


def decode(raw: bytes, code: str) -> dict:
    try:
        obj = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique,
                         parse_constant=_number, parse_float=_number)
    except Rejected:
        raise
    except (ValueError, RecursionError) as exc:
        raise Rejected(code) from exc
    if not isinstance(obj, dict):
        raise Rejected(code)
    return obj


def read_json(path: Path, limit: int = CONFIG_LIMIT) -> dict:
    with path.open("rb") as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise Rejected("CONFIG_SIZE_LIMIT_EXCEEDED")
    return decode(raw.removeprefix(b"\xef\xbb\xbf"), "TRUNCATED_OR_CORRUPT_JSON")


def _tensor(value: dict, payload: int, stub: bool) -> tuple[Tensor, int, int]:
    if not isinstance(value, dict):
        raise Rejected(BAD_WEIGHTS)
    dtype, shape, span = (value.get(key) for key in ("dtype", "shape", "data_offsets"))
    if not isinstance(dtype, str) or dtype not in SIZES:
        raise Rejected("UNSUPPORTED_WEIGHT_DTYPE")
    if not isinstance(shape, list) or len(shape) > 16 or not isinstance(span, list) or len(span) != 2:
        raise Rejected(BAD_WEIGHTS)
    if any(type(v) is not int or v < 0 or v >= 1 << 63 for v in shape + span):
        raise Rejected(BAD_WEIGHTS)
    begin, end = span
    if begin > end or end > payload or (not stub and end - begin != math.prod(shape) * SIZES[dtype]):
        raise Rejected(BAD_WEIGHTS)
    return Tensor(dtype, tuple(shape)), begin, end


def read_header(stream: BinaryIO, size: int, strict: bool) -> Header:
    """Check all offsets, sizes, duplicates and gaps. Read only the header."""
    prefix = stream.read(8)
    if len(prefix) != 8:
        raise Rejected(BAD_WEIGHTS)
    length = int.from_bytes(prefix, "little")
    if length > HEADER_LIMIT:
        raise Rejected("HEADER_SIZE_LIMIT_EXCEEDED")
    if length < 2 or size < length + 8:
        raise Rejected(BAD_WEIGHTS)
    raw = stream.read(length)
    if len(raw) != length or not raw.startswith(b"{"):
        raise Rejected(BAD_WEIGHTS)
    obj = decode(raw, BAD_WEIGHTS)
    metadata = obj.pop("__metadata__", {})
    if not isinstance(metadata, dict) or not all(isinstance(v, str) for v in metadata.values()):
        raise Rejected(BAD_WEIGHTS)
    if not obj or len(obj) > MAX_KEYS:
        raise Rejected(BAD_WEIGHTS)
    payload = size - 8 - length
    stub = payload == 0
    tensors, spans = {}, []
    for name, record in obj.items():
        if not name or len(name) > 2048:
            raise Rejected(BAD_WEIGHTS)
        tensor, start, end = _tensor(record, payload, stub)
        tensors[name] = tensor
        spans.append((start, end))
    cursor = 0
    for start, end in sorted(spans):
        if start != cursor:
            raise Rejected(BAD_WEIGHTS)
        cursor = end
    if cursor != payload:
        raise Rejected(BAD_WEIGHTS)
    stub = stub or "stelaxis_fixture_payload" in metadata
    if strict and stub:
        raise Rejected("HEADER_ONLY_STUB_NOT_RUNNABLE")
    return Header(tensors, metadata, payload, stub)
