"""Translate form keys once and reject unsupported extras before the first update."""
from __future__ import annotations

import inspect
import math
import re

import torch


def _native_name(key):
    if key == "min8bitSize":
        return "min_8bit_size"
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key).lower()


def normalize(name, options):
    if '.' in name and not name.startswith(('torch.optim.', 'stelaxis_train.optimizers.')):
        return options
    converted = {_native_name(k): v for k, v in options.items()}
    if len(converted) != len(options):
        raise ValueError("duplicate optimizer parameter aliases")
    if {"lr", "params", "weight_decay", "initial_lr", "external_warmup_steps", "stelaxis_base_lr"} & converted.keys():
        raise ValueError("optimizer.args cannot override parameter groups or rates")
    if name in {"ademamix8bit", "ademamix", "came"} and ("betas" in converted or "beta3" in converted):
        beta = converted.get("betas", (.9, .999))
        if len(beta) == 3 and "beta3" in converted:
            raise ValueError("duplicate beta3")
        if len(beta) == 2:
            beta += (converted.pop("beta3", .9999),)
        if len(beta) != 3:
            raise ValueError("optimizer requires three betas")
        converted["betas"] = beta
    if name in {"dadapt_adam", "dadapt_adagrad", "prodigy", "prodigy8bit"}:
        # Unlimited growth in the upstream default uses infinity, which is not valid checkpoint JSON.
        converted.setdefault("growth_rate", 1.e30)
    if name in ("adafactor", "stelaxis_train.optimizers.Adafactor"):
        converted.setdefault("relative_step", False)
        converted.setdefault("scale_parameter", False)
        if converted.get("warmup_init") and not converted["relative_step"]:
            raise ValueError("warmup_init requires relative_step")
    if name in ("automagic3", "stelaxis_train.optimizers.Automagic3") and converted.get("fused"):
        raise ValueError("fused updates skip gradient clipping and accumulation")
    return converted


def create(implementation, name, groups, cfg, options):
    if not isinstance(implementation, type) or not issubclass(implementation, torch.optim.Optimizer):
        raise ValueError("optimizer implementation is not available or has not been registered")
    kwargs = normalize(name, options)
    signature = inspect.signature(implementation.__init__)
    expected = {k for k, v in signature.parameters.items()
                if v.kind in (v.KEYWORD_ONLY, v.POSITIONAL_OR_KEYWORD) and k not in ("params", "self")}
    flexible = any(v.kind == v.VAR_KEYWORD for v in signature.parameters.values())
    if flexible and "." in name:
        expected.update(kwargs)
    if set(kwargs) - expected:
        raise ValueError("unsupported optimizer argument: " + ", ".join(sorted(set(kwargs) - expected)))
    relative = name in ("adafactor", "stelaxis_train.optimizers.Adafactor") and kwargs["relative_step"]
    if relative:
        # HF Adafactor's own relative step supplies the nominal LR; never supply two schedules.
        for group in groups:
            group["lr"] = None
    if "lr" in expected or flexible:
        kwargs["lr"] = None if relative else cfg["lr"]
    if "weight_decay" in expected or flexible:
        kwargs["weight_decay"] = cfg["weightDecay"]
    elif cfg["weightDecay"]:
        raise ValueError("selected optimizer has no weight_decay option")
    if name == "muon":
        split = []
        for group in groups:
            for matrix in (True, False):
                params = [p for p in group["params"] if (p.ndim >= 2) == matrix]
                if params:
                    split.append({**group, "params": params, "use_muon": matrix})
        groups = split
    result = implementation(groups, **kwargs)
    for group in result.param_groups:
        if group.get("lr") is None and relative:
            group["lr"] = cfg["lr"]
        if not math.isfinite(float(group["lr"])):
            raise ValueError("optimizer returned an invalid rate")
    return result
