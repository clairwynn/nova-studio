"""Publish new model weights and a separately verifiable full training state."""
from __future__ import annotations

import hashlib
import os
import re
import uuid
import warnings
from dataclasses import dataclass
from pathlib import Path
from ..tensor_paths import native

import torch
from safetensors import safe_open
from safetensors.torch import load_file, save_file

from ..networks import Network
from ..telemetry import wire_path
from .codec import canonical, decode, digest_file, encode, flush, read_json, write_json

_STATE_FILES = ("state.json", "training.safetensors")
_MANIFEST = "state_manifest.json"
_SECRET = re.compile(r"token|password|passwd|authorization|cookie|api[_-]?key|secret|bearer\s+|"
                     r"(?:hf_|ghp_|sk-)[A-Za-z0-9_-]{12}|-----BEGIN [A-Z ]*PRIVATE KEY-----|https?://[^\s/]*@", re.I)
_PRECISIONS = {"fp32": torch.float32, "fp16": torch.float16, "bf16": torch.bfloat16, "fp8": torch.float8_e4m3fn}


@dataclass(frozen=True)
class Saved:
    weights: Path
    state: Path | None
    weights_sha256: str
    state_sha256: str | None
    ema: Path | None = None
    ema_sha256: str | None = None
    export_sha256: str | None = None

    def event(self) -> dict:
        run = self.weights.parent.parent
        values = {"checkpointPath": wire_path(self.weights, run), "checkpointSha256": self.weights_sha256,
                  "checkpointBytes": self.weights.stat().st_size}
        if self.export_sha256:
            values["adapterManifestSha256"] = self.export_sha256
        if self.state:
            values.update({"statePath": wire_path(self.state, run), "stateManifestSha256": self.state_sha256})
        return values


def directory(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    if path.absolute() != path.resolve() or not path.is_dir():
        raise ValueError("unexpected output directory link")
    return path


def _known_file(path: Path) -> None:
    if not path.is_file() or path.resolve() != path.absolute() or path.stat().st_size <= 0:
        raise ValueError("missing, empty or linked checkpoint file")


def binding(cfg: dict, network: Network, fingerprint: str) -> str:
    """Bind resume to the exact base/data identity, hyperparameters and trainable key order."""
    if not isinstance(fingerprint, str) or not fingerprint.strip():
        raise ValueError("a verified model and dataset fingerprint is required")
    names = [(name, list(v.tensor.shape), str(v.tensor.dtype), v.role, v.component) for name, v in network.members.items()]
    keys = ("modelPackId", "network", "optimizer", "scheduler", "steps", "gradAccum", "batchSize", "seed",
            "deterministic", "diffusion", "packOptions", "horizonMode", "epochs", "bucketing", "triggerWord")
    selected = {k: cfg.get(k) for k in keys}
    selected.update(ema=cfg["saving"]["ema"], mixedPrecision=cfg["runtime"]["mixedPrecision"])
    selected["runtime"] = {k: cfg["runtime"].get(k) for k in (
        "quantizeMode", "quantizeGranularity", "quantizeTextEncoder", "gradientCheckpointing",
        "attentionBackend", "allowTf32", "distributedMode", "numProcesses", "torchCompile")}
    return hashlib.sha256(canonical([fingerprint, selected, names])).hexdigest()


def _entry(path: Path) -> dict:
    _known_file(path)
    return {"size": path.stat().st_size, "sha256": digest_file(path)}


def verify_state(path: Path, expected: str) -> dict:
    if path.absolute() != path.resolve() or not path.is_dir():
        raise ValueError("a complete state directory is required")
    if {item.name for item in path.iterdir()} != {*_STATE_FILES, _MANIFEST}:
        raise ValueError("incomplete state directory or unexpected files")
    _known_file(path / _MANIFEST)
    manifest = read_json(path / _MANIFEST, 64 << 10)
    if manifest.get("schemaVersion") != 3 or manifest.get("binding") != expected:
        raise ValueError("checkpoint does not match configuration, model or dataset")
    if type(manifest.get("step")) is not int or manifest["step"] < 1:
        raise ValueError("invalid checkpoint step")
    actual = {name: _entry(path / name) for name in _STATE_FILES}
    if manifest.get("files") != actual:
        raise ValueError("training state integrity check failed")
    return manifest


def read_state(source: Path, expected: str, *, extend_completed=None) -> dict:
    path = source.absolute()
    if path.name in (_MANIFEST, "training.safetensors") and path.is_file():
        path = path.parent
    original = expected
    if extend_completed is not None and path.is_dir() and path.resolve() == path:
        _known_file(path / _MANIFEST)
        header = read_json(path / _MANIFEST, 64 << 10)
        if header.get("reason") == "completed" and header.get("binding") != expected:
            original = header.get("binding")
            if not isinstance(original, str) or not re.fullmatch(r"[0-9a-f]{64}", original):
                raise ValueError("checkpoint binding is invalid")
    manifest = verify_state(path, original)
    state = decode(path)
    if original != expected and (manifest.get("reason") != "completed" or extend_completed(state) != original):
        raise ValueError("checkpoint does not match configuration, model or dataset")
    if state.get("step") != manifest["step"] or state.get("binding") != original:
        raise ValueError("checkpoint and state manifest disagree")
    return state


def load_initial(source: Path, network: Network) -> None:
    _known_file(source)
    if source.suffix != ".safetensors" or source.name == "training.safetensors":
        raise ValueError("initial weights must be a safetensors export, not a resume state")
    with safe_open(native(source), framework="pt", device="cpu") as reader:
        tags = reader.metadata() or {}
        kind = tags.get("stelaxis_export_format")
    if kind == "diffusers_lora" or (not kind and source.name == "pytorch_lora_weights.safetensors"):
        from .interchange import restore_lora
        return restore_lora(source, network)
    tensors = load_file(native(source), device="cpu")
    if any(key.startswith(("lora_unet_", "lora_te_", "lora_te1_", "lora_te2_")) for key in tensors):
        from .interchange import restore_kohya
        return restore_kohya(tensors, network)
    from .interchange import restore_native
    restore_native(tensors, network, tags.get("stelaxis_lora_scales"))


def safe_export_tag(value: str) -> bool:
    return not _SECRET.search(value)


def _metadata(cfg: dict, step: int, network: Network, ema: bool) -> dict[str, str]:
    raw = cfg["saving"]["metadata"]
    if not isinstance(raw, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in raw.items()):
        raise ValueError("expected string metadata")
    if any(k.startswith("stelaxis_") or _SECRET.search(k) or _SECRET.search(v) for k, v in raw.items()):
        raise ValueError("reserved or sensitive metadata")
    meta = {**raw, "stelaxis_step": str(step), "stelaxis_network": cfg["network"]["type"],
            "stelaxis_export_format": "kohya" if cfg.get("outputFormat") == "kohya" else "native",
            "stelaxis_is_ema": str(ema).lower(), "stelaxis_model_pack": cfg.get("modelPackId", "")}
    if cfg.get("triggerWord"):
        meta["stelaxis_trigger_word"] = cfg["triggerWord"]
    if network.adapters:
        factors = {k: v.scale for k, v in network.adapters.items()}
        meta["stelaxis_lora_scales"] = canonical(factors).decode()
    if cfg["saving"].get("embedTagFrequency") and "ss_tag_frequency" in meta and len(canonical(meta)) > 1 << 20:
        del meta["ss_tag_frequency"]
        warnings.warn("标签频率超出导出容量，本次权重未写入该统计。", RuntimeWarning)
    if any(not isinstance(v, str) or _SECRET.search(v) for v in meta.values()) or len(canonical(meta)) > 1 << 20:
        raise ValueError("oversize or sensitive export metadata")
    return meta


def _export(path: Path, network: Network, cfg: dict, step: int, ema: dict | None = None) -> str:
    dtype = _PRECISIONS[cfg["runtime"]["savePrecision"]]
    source = network.state() if ema is None else ema
    if cfg.get("outputFormat") == "kohya":
        from .interchange import kohya_state
        tensors = kohya_state(network, source, dtype)
    else:
        tensors = {k: v.to(device="cpu", dtype=dtype, copy=True).contiguous() for k, v in source.items()}
    if not tensors or not all(bool(torch.isfinite(v.float()).all()) for v in tensors.values()):
        raise FloatingPointError("nonfinite or empty export")
    metadata = _metadata(cfg, step, network, ema is not None)
    save_file(tensors, native(path), metadata=metadata)
    flush(path)
    with safe_open(native(path), framework="pt", device="cpu") as file:
        if set(file.keys()) != tensors.keys() or file.metadata() != metadata:
            raise ValueError("weight metadata did not survive export")
        for k, tensor in tensors.items():
            if not torch.equal(tensor.reshape(-1).view(torch.uint8), file.get_tensor(k).reshape(-1).view(torch.uint8)):
                raise ValueError("weight readback differs from live parameters")
    return digest_file(path)


def publish(output: Path, cfg: dict, step: int, network: Network, state: dict | None,
            *, reason: str, ema: dict | None = None) -> Saved:
    if step <= 0:
        raise ValueError("cannot publish before a verified optimizer update")
    stamp = uuid.uuid4().hex[:14]
    stem = f"{cfg['jobName']}_step{step}_{stamp}"
    staged = output / f".{stem}.part"
    weights = output / f"{stem}.safetensors"
    state_path = state_digest = None
    ema_path = ema_digest = None
    digest = _export(staged, network, cfg, step)
    if ema is not None:
        ema_path = output / f"{stem}_ema.safetensors"
        ema_digest = _export(output / f".{stem}_ema.part", network, cfg, step, ema=ema)
    if state is not None:
        root = directory(output / "state")
        name = f"state_step_{step}_{stamp}"
        state_path, scratch = root / name, root / f".{name}.part"
        scratch.mkdir()
        encode(scratch, state)
        manifest = {"schemaVersion": 3, "step": step, "binding": state["binding"], "reason": reason,
                    "files": {item: _entry(scratch / item) for item in _STATE_FILES},
                    "checkpoint": {"name": weights.name, "sha256": digest}}
        write_json(scratch / _MANIFEST, manifest)
        verify_state(scratch, state["binding"])
        state_digest = digest_file(scratch / _MANIFEST)
        os.replace(scratch, state_path)
    if ema_path:
        os.replace(output / f".{stem}_ema.part", ema_path)
    export_digest = None
    if cfg.get("outputFormat") == "diffusers":
        from .interchange import export_lora
        exports = directory(output / "exports")
        export_lora(exports / stem, network, _PRECISIONS[cfg["runtime"]["savePrecision"]], step,
                    _metadata(cfg, step, network, False))
        export_digest = digest_file(exports / stem / "adapter_manifest.json")
    os.replace(staged, weights)
    if digest_file(weights) != digest:
        raise ValueError("published weight checksum mismatch")
    return Saved(weights, state_path, digest, state_digest, ema_path, ema_digest, export_digest)
