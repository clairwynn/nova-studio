"""Selectable trainable parameters and exact named adapter loading."""
from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Mapping, Sequence

import torch
from torch import nn

from ..training_options import number, positive_int
from .lora import LoRA
from .orthogonal import Orthogonal
from .structured import DoRA, LinearAdapter, LoHa, LoKr

_COMPONENTS = {"main": "trainMain", "te1": "trainTextEncoder", "te2": "trainTextEncoder2"}
_STRUCTURED = {"lokr": LoKr, "loha": LoHa, "dora": DoRA}
_ROLE_MAP = {
    "lora_A.weight": "A", "lora_B.weight": "B",
    "lokr_w2_b": "A", "lokr_w2_a": "B",
    "hada_w1_b": "A", "hada_w2_b": "A", "hada_w1_a": "B", "hada_w2_a": "B",
}
_UNSAFE_FEATURE = re.compile(r"\\(?:[1-9])|\(\?(?:P=|[=!<])")
Targets = Sequence[str] | Mapping[str, str]


def _compile_pattern(pattern: str) -> re.Pattern[str]:
    if not isinstance(pattern, str) or not 1 <= len(pattern) <= 256 or "\0" in pattern:
        raise ValueError("invalid network regex pattern")
    if _UNSAFE_FEATURE.search(pattern):
        raise ValueError("unsafe network regex pattern")
    frames: list[dict[str, bool]] = [{"quant": False, "alt": False}]
    last_group: dict[str, bool] | None = None
    in_class = False
    prev_quant = False
    i, n = 0, len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "\\":
            i += 2
            last_group, prev_quant = None, False
            continue
        if in_class:
            if ch == "]":
                in_class = False
            i += 1
            continue
        if ch == "[":
            in_class, last_group, prev_quant = True, None, False
            i += 1
            continue
        if ch == "(":
            frames.append({"quant": False, "alt": False})
            last_group, prev_quant = None, False
            i += 1
            continue
        if ch == ")":
            if len(frames) > 1:
                closed = frames.pop()
                frames[-1]["quant"] |= closed["quant"]
                frames[-1]["alt"] |= closed["alt"]
                last_group = closed
            prev_quant = False
            i += 1
            continue
        if ch == "|":
            frames[-1]["alt"] = True
            last_group, prev_quant = None, False
            i += 1
            continue
        if ch in "+*?" or ch == "{":
            if ch == "?" and prev_quant:
                prev_quant = False
                i += 1
                continue
            if prev_quant:
                raise ValueError("unsafe stacked regex quantifier")
            repeating = ch in "+*"
            if ch == "{":
                end = pattern.find("}", i + 1)
                if end == -1 or not re.fullmatch(r"\d+(?:,\d*)?", pattern[i + 1:end]):
                    last_group, prev_quant = None, False
                    i += 1
                    continue
                body = pattern[i + 1:end]
                repeating = "," in body or int(body) > 1
                i = end
            if repeating:
                if last_group is not None and (last_group["quant"] or last_group["alt"]):
                    raise ValueError("unsafe nested regex quantifier")
                frames[-1]["quant"] = True
            last_group, prev_quant = None, True
            i += 1
            continue
        last_group, prev_quant = None, False
        i += 1
    return re.compile(pattern)


def _compile_list(items, field: str) -> list[re.Pattern[str]]:
    if not isinstance(items, list) or len(items) > 64:
        raise ValueError(f"invalid {field} list")
    return [_compile_pattern(v) for v in items]


def _by_prefix(values: dict, name: str, default):
    choices = [k for k in values if k == name or name.startswith(k + ".")]
    return values[max(choices, key=len)] if choices else default


def _owner(name: str, targets: Targets) -> str:
    if isinstance(targets, Mapping):
        value = _by_prefix(targets, name, None)
        if value is not None:
            if value not in _COMPONENTS:
                raise ValueError("unexpected training component")
            return value
    root = name.partition(".")[0]
    if root in ("text_encoder", "text_encoder_1", "te1"):
        return "te1"
    if root in ("text_encoder_2", "te2"):
        return "te2"
    return "main"


@dataclass(frozen=True)
class Member:
    tensor: nn.Parameter
    component: str
    role: str
    lr_factor: float
    train_at: int


@dataclass
class Network:
    members: dict[str, Member]
    adapters: dict[str, LoRA | LinearAdapter]

    def assign_step(self, completed: int) -> bool:
        active = False
        for item in self.members.values():
            enabled = completed >= item.train_at
            item.tensor.requires_grad_(enabled)
            active |= enabled
        return active

    def state(self) -> dict[str, torch.Tensor]:
        return {name: m.tensor.detach() for name, m in self.members.items()}

    @torch.no_grad()
    def restore(self, tensors: dict[str, torch.Tensor]) -> None:
        if tensors.keys() != self.members.keys():
            raise ValueError("unexpected or missing trained parameters")
        for key, value in tensors.items():
            target = self.members[key].tensor
            if not value.is_floating_point() or value.shape != target.shape or not bool(torch.isfinite(value).all()):
                raise ValueError("invalid parameter shape or content")
        for key, value in tensors.items():
            self.members[key].tensor.copy_(value)

    def merge_to(self, model: nn.Module) -> nn.Module:
        for name, adapter in self.adapters.items():
            holder, _, leaf = name.rpartition(".")
            parent = model.get_submodule(holder)
            if getattr(parent, leaf) is not adapter:
                raise ValueError("adapter no longer installed in this model")
            from ..memory import FrozenLinear
            if isinstance(adapter.base, FrozenLinear):
                base = adapter.base
                dense = nn.Linear(base.in_features,base.out_features,base.bias is not None,
                                  device=base.compute,dtype=base.precision)
                with torch.no_grad():
                    dense.weight.copy_(base.weight)
                    if base.bias is not None:
                        dense.bias.copy_(base.bias)
                adapter.base = dense.requires_grad_(False)
            setattr(parent, leaf, adapter.merge_to())
        self.adapters.clear()
        return model


def inject(model: nn.Module, targets: Targets, cfg: dict) -> Network:
    """Attach once to fresh model parameters. Supports exact component labels in a mapping."""
    kind = cfg["type"]
    if kind not in ("lora", "locon", "full", "oft", "boft", *_STRUCTURED.keys()):
        raise ValueError("unsupported network type")
    allowed = {"blockSize"} if kind in ("oft", "boft") else set()
    if set(cfg.get("extraArgs", {})) - allowed:
        raise ValueError("unsupported network constructor arguments")
    if isinstance(targets, (str, bytes)) or len(set(targets)) != len(targets):
        raise ValueError("targets must be a list of unique qualified module names")
    include, exclude = (_compile_list(cfg[n], n) for n in ("includePatterns", "excludePatterns"))
    if not isinstance(cfg["freezeSchedule"], list) or len(cfg["freezeSchedule"]) > 64:
        raise ValueError("invalid freezeSchedule list")
    schedule = [(_compile_pattern(x["pattern"]), positive_int(x["unfreezeAtStep"], "unfreezeAtStep", 0))
                for x in cfg["freezeSchedule"]]
    members, adapters, seen = {}, {}, set()

    def eligible(name: str) -> bool:
        if not number(_by_prefix(cfg["blockLrMultipliers"], name, 1), "blockLrMultipliers", zero=True):
            return False
        return (cfg[_COMPONENTS[_owner(name, targets)]] and (not include or any(r.search(name) for r in include))
                and not any(r.search(name) for r in exclude))

    def add(name: str, parameter: nn.Parameter, layer: str, role: str) -> None:
        if id(parameter) in seen or not parameter.is_floating_point():
            raise ValueError("shared or non-floating trainable parameter")
        seen.add(id(parameter))
        train_at = max((i for r, i in schedule if r.search(name)), default=0)
        scale = number(_by_prefix(cfg["blockLrMultipliers"], layer, 1), "blockLrMultipliers")
        members[name] = Member(parameter, _owner(layer, targets), role, scale, train_at)

    if kind == "full":
        for name, parameter in model.named_parameters():
            if eligible(name):
                add(name, parameter, name.rpartition(".")[0], "full")
    else:
        aliases = {}
        for path, module in model.named_modules(remove_duplicate=False):
            aliases[id(module)] = aliases.get(id(module), 0) + 1
        for name in targets:
            if not name or not isinstance(name, str):
                raise ValueError("expected a qualified module name")
            layer = model.get_submodule(name)
            if not eligible(name):
                continue
            if not isinstance(layer, (nn.Linear, nn.Conv2d)) or aliases[id(layer)] != 1:
                raise ValueError("unsupported or shared adapter target")
            family = "linear" if isinstance(layer, nn.Linear) else "conv"
            dim = _by_prefix(cfg["blockDims"], name, cfg[family + "Dim"])
            if type(dim) is int and dim == 0:
                continue
            rank = positive_int(dim, "blockDims")
            alpha = number(cfg[family + "Alpha"], "alpha")
            strength = _by_prefix(cfg["blockWeights"], name, 1)
            if type(strength) not in (int, float) or not math.isfinite(strength):
                raise ValueError("invalid block weight")
            if not strength:
                continue
            options = {"rank": rank, "alpha": alpha, "strength": strength, "cfg": cfg}
            if kind in ("lora", "locon"):
                adapter = LoRA(layer, **options)
            elif not isinstance(layer, nn.Linear):
                raise ValueError("structured adapters require linear targets")
            elif kind in ("oft", "boft"):
                adapter = Orthogonal(layer, butterfly=kind == "boft", **options)
            else:
                adapter = _STRUCTURED[kind](layer, **options)
            adapters[name] = adapter
            for path, parameter in adapter.named_parameters():
                if path.startswith("base."):
                    continue
                role = _ROLE_MAP.get(path, kind)
                add(f"{name}.{path}", parameter, name, role)
    if kind == "locon" and cfg.get("convDim") and not any(isinstance(mod.base, nn.Conv2d) for mod in adapters.values()):
        raise ValueError("no Conv2d projection matched the LoCon filters")
    if not members:
        raise ValueError("no trainable parameter matched the selected network")
    model.requires_grad_(False)
    for name, adapter in adapters.items():
        holder, _, leaf = name.rpartition(".")
        setattr(model.get_submodule(holder), leaf, adapter)
    network = Network(members, adapters)
    network.assign_step(0)
    return network


__all__ = ["inject", "Network", "Targets", "LoRA", "LoHa", "LoKr", "DoRA", "Orthogonal"]
