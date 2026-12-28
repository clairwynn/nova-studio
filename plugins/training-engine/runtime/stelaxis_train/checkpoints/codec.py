"""A tensor table and a typed JSON tree instead of executable checkpoint objects."""
from __future__ import annotations

import hashlib
import json
import math
import os
from pathlib import Path
from ..tensor_paths import native

import numpy as np
import torch
from safetensors.torch import load_file, save_file

MAX_TREE = 32 * 1024 * 1024


def canonical(value) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()


def digest_file(path: Path) -> str:
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for part in iter(lambda: stream.read(1 << 20), b""):
            sha.update(part)
    return sha.hexdigest()


def flush(path: Path) -> None:
    with path.open("rb+") as stream:
        os.fsync(stream.fileno())


def write_json(path: Path, obj: dict) -> None:
    payload = canonical(obj)
    if len(payload) > MAX_TREE:
        raise ValueError("checkpoint metadata exceeds 32 MiB")
    with path.open("xb") as stream:
        stream.write(payload)
        stream.flush()
        os.fsync(stream.fileno())


def _unique(pairs):
    value = dict(pairs)
    if len(pairs) != len(value):
        raise ValueError("duplicate key in checkpoint")
    return value


def read_json(path: Path, limit: int = MAX_TREE) -> dict:
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("checkpoint metadata exceeds limit")
    value = json.loads(data.decode(), object_pairs_hook=_unique)
    if not isinstance(value, dict):
        raise ValueError("invalid checkpoint document")
    return value


def _pack(value, tensors: dict[str, torch.Tensor], depth=0):
    if depth > 48:
        raise ValueError("checkpoint state is too deeply nested")
    if isinstance(value, torch.Tensor):
        if value.layout != torch.strided:
            raise TypeError("a dense optimizer state is required")
        key = f"t{len(tensors)}"
        tensor = value.detach().to("cpu", copy=True).contiguous()
        if tensor.is_floating_point() and not bool(torch.isfinite(tensor).all()):
            raise FloatingPointError("nonfinite training state")
        tensors[key] = tensor
        return ["tensor", key]
    if isinstance(value, np.ndarray):
        return ["array", _pack(torch.from_numpy(value.copy()), tensors, depth + 1)]
    if isinstance(value, np.generic):
        value = value.item()
    if value is None or type(value) in (str, int, float, bool):
        return value
    if type(value) in (list, tuple):
        return ["tuple" if isinstance(value, tuple) else "list", [_pack(v, tensors, depth + 1) for v in value]]
    if isinstance(value, dict):
        if any(type(key) not in (str, int) for key in value):
            raise TypeError("state mapping keys must be integers or strings")
        return ["map", [[k, _pack(v, tensors, depth + 1)] for k, v in value.items()]]
    raise TypeError("unsupported checkpoint type")


def _unpack(value, tensors: dict[str, torch.Tensor], depth=0):
    if depth > 48:
        raise ValueError("state nesting exceeds limit")
    if type(value) is float and not math.isfinite(value):
        raise ValueError("nonfinite state scalar")
    if value is None or type(value) in (str, int, float, bool):
        return value
    if not isinstance(value, list) or len(value) != 2:
        raise ValueError("invalid state encoding")
    tag, data = value
    if tag == "tensor":
        if not isinstance(data, str) or data not in tensors:
            raise ValueError("missing or reused tensor")
        tensor = tensors.pop(data)
        if tensor.is_floating_point() and not bool(torch.isfinite(tensor).all()):
            raise ValueError("nonfinite checkpoint tensor")
        return tensor
    if tag == "array":
        tensor = _unpack(data, tensors, depth + 1)
        if not isinstance(tensor, torch.Tensor):
            raise ValueError("expected an array tensor")
        return tensor.numpy()
    if not isinstance(data, list):
        raise ValueError("invalid container encoding")
    if tag in ("list", "tuple"):
        result = [_unpack(v, tensors, depth + 1) for v in data]
        return tuple(result) if tag == "tuple" else result
    if tag == "map":
        result = {}
        for entry in data:
            if not isinstance(entry, list) or len(entry) != 2:
                raise ValueError("invalid checkpoint entry")
            key, val = entry
            if type(key) not in (str, int) or key in result:
                raise ValueError("invalid or repeated key")
            result[key] = _unpack(val, tensors, depth + 1)
        return result
    raise ValueError("unsupported checkpoint tag")


def encode(path: Path, state: dict) -> None:
    tensors = {}
    tree = _pack(state, tensors)
    write_json(path / "state.json", {"version": 1, "tree": tree})
    data = path / "training.safetensors"
    save_file(tensors, native(data))
    flush(data)


def decode(path: Path) -> dict:
    wrapped = read_json(path / "state.json")
    if wrapped.get("version") != 1:
        raise ValueError("unsupported training state version")
    tensors = load_file(native(path / "training.safetensors"), device="cpu")
    result = _unpack(wrapped["tree"], tensors)
    if tensors or not isinstance(result, dict):
        raise ValueError("invalid training metadata or unclaimed tensors")
    return result
