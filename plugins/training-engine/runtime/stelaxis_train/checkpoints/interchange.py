"""PEFT, Diffusers and Kohya interchange for low-rank residuals.

Scale is folded into B exactly once. PEFT and Diffusers use unit alpha/rank;
native checkpoints keep unfused factors for exact continuation.
"""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import uuid

import torch
from torch import nn
from safetensors import safe_open
from safetensors.torch import save_file

from ..tensor_paths import native
from ..networks import LoRA
from .codec import _unique, digest_file, flush, write_json

_COMPONENTS = ("transformer", "text_encoder", "text_encoder_2")
_A, _B = ".lora_A.weight", ".lora_B.weight"


def _split(layer):
    prefix, _, name = layer.partition(".")
    if prefix not in _COMPONENTS:
        return "transformer", layer
    if not name:
        raise ValueError("missing adapter layer name")
    return prefix, name


def _checked(path: Path, state, metadata):
    if not state or not all(torch.isfinite(v.float()).all() for v in state.values()):
        raise ValueError("empty or nonfinite adapter export")
    tags = {**(metadata or {}), "format": "pt"}
    save_file(state, native(path), metadata=tags)
    flush(path)
    with safe_open(native(path), framework="pt", device="cpu") as reader:
        if reader.metadata() != tags:
            raise ValueError("export metadata did not survive serialization")
        if set(reader.keys()) != state.keys() or any(not torch.equal(v.float(),reader.get_tensor(k).float()) for k,v in state.items()):
            raise ValueError("adapter export verification failed")


def export_lora(path: Path, network, dtype, step: int, metadata=None):
    if path.exists() or path.is_symlink() or not network.adapters:
        raise ValueError("a new export directory and LoRA layers are required")
    groups, merged = {}, {}
    for layer, mod in network.adapters.items():
        if not isinstance(mod,LoRA) or not isinstance(mod.base,nn.Linear):
            raise ValueError("PEFT/Diffusers export requires a linear LoRA")
        prefix, name = _split(layer)
        state, ranks = groups.setdefault(prefix, ({}, {}))
        if name in ranks or not math.isfinite(mod.scale) or not mod.scale:
            raise ValueError("invalid LoRA scale or layer")
        a = mod.lora_A.weight.detach().to(dtype=dtype, device="cpu").contiguous()
        b = (mod.lora_B.weight.detach().float() * mod.scale).to(device="cpu", dtype=dtype).contiguous()
        ranks[name] = a.shape[0]
        for suffix, value in ((_A,a),(_B,b)):
            state["base_model.model." + name + suffix] = value
            merged[prefix + "." + name + suffix] = value

    stage = path.with_name("." + uuid.uuid4().hex[:12] + ".part")
    stage.mkdir()
    for prefix, (state, ranks) in groups.items():
        folder = stage / prefix
        folder.mkdir()
        default = next(iter(ranks.values()))
        pattern = {k:v for k,v in ranks.items() if v != default}
        write_json(folder/"adapter_config.json",{
            "peft_type":"LORA", "bias":"none", "inference_mode":True, "r":default, "lora_alpha":default,
            "lora_dropout":0., "target_modules":sorted(ranks), "rank_pattern":pattern, "alpha_pattern":pattern,
            "use_rslora":False, "use_dora":False,
        })
        _checked(folder/"adapter_model.safetensors", state, metadata)
    _checked(stage/"pytorch_lora_weights.safetensors", merged,
             {**(metadata or {}), "stelaxis_export_format": "diffusers_lora"})
    files = {p.relative_to(stage).as_posix():{"size":p.stat().st_size, "sha256":digest_file(p)}
             for p in sorted(stage.rglob("*")) if p.is_file()}
    write_json(stage/"adapter_manifest.json",{"step":step, "components":sorted(groups), "files":files})
    os.replace(stage, path)


def restore_lora(path: Path, network):
    """Reverse the explicitly normalized export without changing the module's run-time alpha."""
    state = {}
    if not network.adapters:
        raise ValueError("missing adapter targets")
    with safe_open(native(path), framework="pt", device="cpu") as reader:
        names = set(reader.keys())
        for layer, mod in network.adapters.items():
            if not isinstance(mod, LoRA) or not math.isfinite(mod.scale) or not mod.scale:
                raise ValueError("incompatible adapter")
            prefix, name = _split(layer)
            for suffix in (_A,_B):
                key = prefix + "." + name + suffix
                if key not in names:
                    raise ValueError("missing LoRA layer")
                names.remove(key)
                val = reader.get_tensor(key)
                state[layer + suffix] = val.float() / mod.scale if suffix == _B else val
        if names:
            raise ValueError("unexpected LoRA layer")
    network.restore(state)


def restore_native(tensors, network, encoded_scales):
    """Preserve the effective update of an unfused native adapter under a new alpha."""
    if encoded_scales is None:
        return network.restore(tensors)
    if len(encoded_scales.encode("utf8")) > 1 << 20:
        raise ValueError("oversize native scales")
    factors = json.loads(encoded_scales, object_pairs_hook=_unique, parse_int=float)
    if not isinstance(factors, dict) or factors.keys() != network.adapters.keys():
        raise ValueError("native scales do not match adapter targets")
    state = dict(tensors)
    for layer, mod in network.adapters.items():
        old, new = factors[layer], mod.scale
        if (type(old) is not float or not old or not math.isfinite(old)
                or not new or not math.isfinite(new)):
            raise ValueError("invalid native adapter scale")
        if old == new:
            continue
        key = layer + _B
        if not isinstance(mod, LoRA) or key not in state or not state[key].is_floating_point():
            raise ValueError("cannot adjust this native adapter scale")
        value = state[key].float() * (old / new)
        state[key] = value.to(dtype=mod.lora_B.weight.dtype)
    network.restore(state)


def _kohya_modules(network):
    """Resolve names from the selected model; never guess where underscores represent dots."""
    if not network.adapters:
        raise ValueError("missing adapter targets")
    multi = any(layer.startswith("text_encoder_2.") for layer in network.adapters)
    prefixes = {"transformer": "lora_unet_", "text_encoder": "lora_te1_" if multi else "lora_te_",
                "text_encoder_2": "lora_te2_"}
    used = set()
    for layer, mod in network.adapters.items():
        if not isinstance(mod, LoRA) or not math.isfinite(mod.scale) or not mod.scale:
            raise ValueError("Kohya export requires scaled LoRA or LoCon")
        prefix, name = _split(layer)
        key = prefixes[prefix] + name.replace(".", "_")
        if key in used:
            raise ValueError("ambiguous Kohya layer name")
        used.add(key)
        yield key, layer, mod


def kohya_state(network, source, dtype):
    result = {}
    for key, layer, mod in _kohya_modules(network):
        down, up = source[layer + _A], source[layer + _B]
        alpha = float(mod.alpha)
        if not math.isfinite(alpha) or alpha <= 0:
            raise ValueError("invalid network alpha")
        # Preserve the declared alpha while folding any independent block strength into up.
        gain = mod.scale * down.shape[0] / alpha
        result[key + ".lora_down.weight"] = down.detach().to(device="cpu", dtype=dtype, copy=True).contiguous()
        result[key + ".lora_up.weight"] = (up.detach().float() * gain).to(device="cpu", dtype=dtype).contiguous()
        result[key + ".alpha"] = torch.tensor(alpha, dtype=torch.float32)
    if len(result) * 2 != len(source) * 3:
        raise ValueError("unexpected adapter parameters")
    return result


def restore_kohya(state, network):
    native_state, consumed = {}, set()
    for key, layer, mod in _kohya_modules(network):
        a, b, alpha = (key + suffix for suffix in (".lora_down.weight", ".lora_up.weight", ".alpha"))
        if not {a, b, alpha} <= state.keys() or state[alpha].numel() != 1:
            raise ValueError("incomplete Kohya adapter")
        rank = mod.lora_A.weight.shape[0]
        scale = float(state[alpha].item()) / rank
        if not math.isfinite(scale) or scale <= 0 or not state[b].is_floating_point():
            raise ValueError("invalid Kohya alpha or weight")
        native_state[layer + _A] = state[a]
        native_state[layer + _B] = state[b].float() * (scale / mod.scale)
        consumed.update((a, b, alpha))
    if consumed != state.keys():
        raise ValueError("unexpected Kohya parameters")
    network.restore(native_state)
