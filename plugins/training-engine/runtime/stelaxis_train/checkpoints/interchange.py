"""PEFT component directories and a Diffusers state dict for linear LoRA.

Scale is folded into B exactly once. The two public formats have unit alpha/rank;
native checkpoints keep unfused factors for exact continuation.
"""
from __future__ import annotations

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
from .codec import digest_file, flush, write_json

_COMPONENTS = ("transformer", "text_encoder", "text_encoder_2")
_A, _B = ".lora_A.weight", ".lora_B.weight"


def _split(layer):
    prefix, _, name = layer.partition(".")
    if prefix not in _COMPONENTS:
        return "transformer", layer
    if not name:
        raise ValueError("missing adapter layer name")
    return prefix, name


def _checked(path: Path, state):
    if not state or not all(torch.isfinite(v.float()).all() for v in state.values()):
        raise ValueError("empty or nonfinite adapter export")
    save_file(state, native(path), metadata={"format":"pt"})
    flush(path)
    with safe_open(native(path), framework="pt", device="cpu") as reader:
        if set(reader.keys()) != state.keys() or any(not torch.equal(v.float(),reader.get_tensor(k).float()) for k,v in state.items()):
            raise ValueError("adapter export verification failed")


def export_lora(path: Path, network, dtype, step: int):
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
        _checked(folder/"adapter_model.safetensors", state)
    _checked(stage/"pytorch_lora_weights.safetensors", merged)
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
