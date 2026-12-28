"""Resolve local component slots. Index keys are never evidence of tensor presence."""
from __future__ import annotations

import os
import stat
from dataclasses import dataclass, field
from pathlib import Path, PureWindowsPath
from typing import Mapping

from .formats import HEADER_LIMIT, MAX_KEYS, Rejected, Tensor, read_header, read_json
from .gguf import read_gguf

SLOTS = {"transformer", "text_encoder", "vae", "tokenizer", "t5_tokenizer", "scheduler", "text_conditioner"}
ALIASES = {"unet": "transformer", "backbone": "transformer", "llm_adapter": "text_conditioner"}
WEIGHTS = {".safetensors", ".gguf", ".dat", ".ckpt", ".bin", ".pt", ".pth", ".onnx"}
IGNORE = {".md", ".txt", ".toml", ".yaml", ".yml", ".py", ".pyi", ".gitattributes", ".jinja",
          ".png", ".jpg", ".webp", ".jpeg", ".svg", ".lock", ".model", ".gitignore"}


@dataclass(slots=True)
class Catalog:
    strict: bool
    directory: bool
    configs: dict[str, dict] = field(default_factory=dict)
    weights: dict[str, dict[str, Tensor]] = field(default_factory=dict)
    metadata: list[dict] = field(default_factory=list)
    token_data: set[str] = field(default_factory=set)
    chat: bool = False
    quantized: bool = False
    gguf: tuple[str, list[str]] | None = None
    files: int = 0
    shards: int = 0
    total_names: int = 0
    total_header: int = 0
    total_bytes: int = 0

    def config(self, slot: str) -> dict:
        return self.configs.get(slot, {})

    def tensors(self, slot: str) -> dict[str, Tensor]:
        return self.weights.get(slot, {})

    def put(self, slot: str, data: dict) -> None:
        if slot in self.configs:
            raise Rejected("DUPLICATE_COMPONENT_CONFIG")
        if slot == "pipeline" and data.get("_class_name") == "AnimaModularPipeline":
            # Official modular exports can include a third item with loading hints.
            data = data.copy()
            for role in SLOTS:
                item = data.get(role)
                if not isinstance(item, list) or len(item) != 3:
                    continue
                details = item[2]
                library = "transformers" if role in {"tokenizer", "t5_tokenizer", "text_encoder"} else "diffusers"
                if (not isinstance(details, dict) or item[0] != library or
                        details.get("type_hint", item[:2]) != item[:2] or
                        details.get("subfolder", role) != role):
                    raise Rejected("INCONSISTENT_MODULAR_DESCRIPTOR")
                data[role] = item[:2]
        self.configs[slot] = data

    def charge(self, used: int) -> None:
        self.total_header += used
        if self.total_header > 64 << 20:
            raise Rejected("INSPECTION_SIZE_LIMIT_EXCEEDED")


def _regular(path: Path) -> bool:
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise Rejected("UNSUPPORTED_LINK")
    if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
        raise Rejected("NOT_A_LOCAL_FILE")
    return stat.S_ISREG(info.st_mode)


def _local(arg: Path | str) -> Path:
    if not isinstance(arg, (Path, str)) or not str(arg).strip():
        raise Rejected("INVALID_LOCAL_PATH")
    path = Path(arg)
    if (".." in path.parts or str(arg).startswith(("//", "\\\\")) or
            ":" in str(path)[len(path.drive):] or (path.drive and not path.is_absolute())):
        raise Rejected("INVALID_LOCAL_PATH")
    path = path.absolute()
    for parent in reversed(path.parents):
        if _regular(parent):
            raise Rejected("INVALID_LOCAL_PATH")
    return path


def _weights(c: Catalog, role: str, path: Path) -> set[str]:
    with path.open("rb") as stream:
        size = os.fstat(stream.fileno()).st_size
        magic = stream.read(4)
        stream.seek(0)
        if magic == b"GGUF":
            if c.gguf:
                raise Rejected("MULTIPLE_GGUF_ARCHIVES")
            c.gguf = read_gguf(stream, size)
            return set()
        if magic.startswith((b"PK\x03\x04", b"\x80\x04", b"\x80\x05")):
            raise Rejected("OPAQUE_OR_UNSAFE_WEIGHT_CONTAINER")
        header = read_header(stream, size, c.strict)
        c.charge(stream.tell())
    c.total_names += len(header.tensors)
    if c.total_names > MAX_KEYS:
        raise Rejected("TOO_MANY_TENSORS")
    data = c.weights.setdefault(role, {})
    keys = set(header.tensors)
    if keys.intersection(data):
        raise Rejected("DUPLICATE_WEIGHT_KEY")
    data.update(header.tensors)
    c.total_bytes += header.size
    c.files += 1
    if role == "transformer":
        c.metadata.append(header.metadata)
    if any(header.metadata.get(k) for k in ("_quantization_metadata", "quant_method", "quantization_config")):
        c.quantized = True
    return keys


def _index(data: dict) -> tuple[dict[str, set[str]], int | None]:
    weight_map = data.get("weight_map")
    if not isinstance(weight_map, dict) or not 0 < len(weight_map) <= MAX_KEYS:
        raise Rejected("INVALID_SHARD_INDEX")
    result = {}
    for key, entry in weight_map.items():
        if (not key or not isinstance(entry, str) or not entry or "/" in entry or "\\" in entry
                or entry in (".", "..") or ":" in entry or entry != entry.rstrip(" .")
                or "\0" in entry or PureWindowsPath(entry).name != entry):
            raise Rejected("INVALID_SHARD_REFERENCE")
        result.setdefault(entry, set()).add(key)
    metadata = data.get("metadata", {})
    if not isinstance(metadata, dict):
        raise Rejected("INVALID_SHARD_INDEX")
    expected = metadata.get("total_size")
    if expected is not None and (type(expected) is not int or expected < 0):
        raise Rejected("INVALID_SHARD_INDEX")
    if len(result) > 1024:
        raise Rejected("TOO_MANY_MODEL_FILES")
    return result, expected


def _token_data(c: Catalog, role: str, files: dict[str, Path]) -> None:
    if role not in ("tokenizer", "t5_tokenizer"):
        return
    if role == "tokenizer" and "chat_template.jinja" in files:
        with files["chat_template.jinja"].open("rb") as fh:
            c.chat = bool(fh.read(8192).strip())
    if "tokenizer.json" in files:
        payload = _json(c, files["tokenizer.json"], HEADER_LIMIT)
        model = payload.get("model")
        if not isinstance(model, dict):
            return
        vocab = model.get("vocab")
        qwen = (role == "tokenizer" and model.get("type") == "BPE" and isinstance(vocab, dict)
                and bool(vocab) and isinstance(model.get("merges"), list) and bool(model["merges"]))
        t5 = role == "t5_tokenizer" and model.get("type") == "Unigram" and isinstance(vocab, list) and bool(vocab)
        if qwen or t5:
            c.token_data.add(role)
    elif role == "t5_tokenizer" and "spiece.model" in files and files["spiece.model"].stat().st_size > 0:
        c.token_data.add(role)
    elif {"vocab.json", "merges.txt"}.issubset(files):
        if _json(c, files["vocab.json"], HEADER_LIMIT) and files["merges.txt"].stat().st_size > 0:
            c.token_data.add(role)


def _json(c: Catalog, path: Path, limit: int = 8 << 20) -> dict:
    c.charge(path.stat().st_size)
    return read_json(path, limit)


def _related_index(c: Catalog, file: Path) -> Path | None:
    """A selected individual shard must not bypass its owning index."""
    if file.suffix.lower() not in WEIGHTS:
        return None
    matched = None
    for i, index in enumerate(file.parent.glob("*.index.json")):
        if i >= 32 or not _regular(index):
            raise Rejected("AMBIGUOUS_SHARD_INDEX")
        entries = _json(c, index).get("weight_map")
        if not isinstance(entries, dict) or file.name not in entries.values():
            continue
        if matched:
            raise Rejected("AMBIGUOUS_SHARD_INDEX")
        matched = index
    return matched


def _scan(c: Catalog, path: Path, role: str, overrides: set[str]) -> None:
    root = not role
    role = role or "transformer"
    files = {}
    directories = {}
    single = _regular(path)
    if single:
        path = _related_index(c, path) or path
        files[path.name] = path
    else:
        for n, entry in enumerate(path.iterdir()):
            if n >= 1024:
                raise Rejected("TOO_MANY_MODEL_FILES")
            slot = ALIASES.get(entry.name, entry.name)
            if _regular(entry):
                files[entry.name] = entry
            elif root and slot in SLOTS and slot not in overrides:
                if slot in directories:
                    raise Rejected("DUPLICATE_COMPONENT_SLOT")
                directories[slot] = entry
    _token_data(c, role, files)
    mapping, expected_size = None, None
    for name, entry in files.items():
        if entry.suffix.lower() != ".json" or name in ("tokenizer.json", "vocab.json"):
            continue
        obj = _json(c, entry)
        if "weight_map" in obj or name.endswith(".index.json"):
            if mapping is not None:
                raise Rejected("AMBIGUOUS_SHARD_INDEX")
            mapping, expected_size = _index(obj)
        elif (name in ("model_index.json", "modular_model_index.json")
              or str(obj.get("_class_name", "")).endswith("Pipeline")):
            c.put("pipeline", obj)
        elif name == "adapter_config.json" or "peft_type" in obj:
            c.put("adapter", obj)
        elif name in ("config.json", "tokenizer_config.json", "scheduler_config.json") or single:
            c.put(role, obj)
    if mapping:
        if single:
            files = {name: path.parent / name for name in mapping}
            for entry in files.values():
                try:
                    regular = _regular(entry)
                except FileNotFoundError:
                    regular = False
                if not regular:
                    raise Rejected("MISSING_WEIGHT_SHARD", role)
        elif not mapping.keys() <= files.keys():
            raise Rejected("MISSING_WEIGHT_SHARD", role)
        start_size = c.total_bytes
        for name, keys in mapping.items():
            if _weights(c, role, files[name]) != keys:
                raise Rejected("SHARD_KEY_MISMATCH")
        if expected_size is not None and expected_size != c.total_bytes - start_size:
            raise Rejected("SHARD_SIZE_MISMATCH")
        c.shards += len(mapping)
    for name, entry in files.items():
        if mapping and name in mapping:
            continue
        suffix = entry.suffix.lower()
        if suffix == ".json" or suffix in IGNORE or name.startswith(".") and suffix not in WEIGHTS:
            continue
        if not single and suffix not in WEIGHTS:
            with entry.open("rb") as fh:
                prefix = fh.read(9)
            if not (prefix.startswith(b"GGUF") or prefix[8:9] == b"{"):
                continue
        if mapping:
            raise Rejected("UNINDEXED_WEIGHT_FILE")
        _weights(c, role, entry)
    for slot, entry in directories.items():
        _scan(c, entry, slot, set())


def collect(target: str | Path, slots: Mapping[str, Path | str] | None, strict: bool) -> Catalog:
    path = _local(target)
    catalog = Catalog(strict, not _regular(path))
    if slots is not None and not isinstance(slots, Mapping):
        raise Rejected("INVALID_ASSET_SLOTS")
    normalized = {}
    for name, value in (slots or {}).items():
        role = ALIASES.get(name, name)
        if role not in SLOTS or role in normalized or role == "transformer":
            raise Rejected("INVALID_ASSET_SLOT")
        normalized[role] = _local(value)
    _scan(catalog, path, "", set(normalized))
    for role, item in normalized.items():
        _scan(catalog, item, role, set())
    return catalog
