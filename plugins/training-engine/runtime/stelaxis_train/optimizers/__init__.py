"""Parameter groups retain their provenance so hot LR changes survive scheduling."""
from __future__ import annotations

import math
from typing import Mapping

import torch

from ..networks import Network
from ..training_options import number
from .automagic import Automagic
from .automagic2 import Automagic2
from .automagic3 import Automagic3
from .arguments import create
from .variants import AdEMAMix, CautiousAdamW, Compass, Sophia
from .native import CAME, Lion, ScheduleFreeAdamW

LR_FIELDS = {"main": "unetLr", "te1": "textEncoderLr", "te2": "textEncoder2Lr"}


def group_lr(group: dict, cfg: dict) -> float:
    override = cfg.get(LR_FIELDS[group["component"]])
    base = cfg["lr"] if override is None else override
    scale = group["scale"]
    if group.get("role") == "B" and "layer_scale" in group:
        scale = group["layer_scale"] * (cfg.get("loraPlusLrRatio") or 1.)
    return number(base * scale, "group lr")


def parameter_groups(network: Network, cfg: dict) -> list[dict]:
    groups, seen = {}, set()
    for member in network.members.values():
        if id(member.tensor) in seen:
            raise ValueError("duplicate parameter in optimizer")
        seen.add(id(member.tensor))
        plus = (cfg.get("loraPlusLrRatio") or 1.0) if member.role == "B" else 1.0
        scale = number(member.lr_factor * plus, "LR multiplier")
        key = member.component, member.role, scale
        if key not in groups:
            group = {"params": [], "component": member.component, "role": member.role, "scale": scale}
            group["layer_scale"] = member.lr_factor
            group["lr"] = group_lr(group, cfg)
            groups[key] = group
        groups[key]["params"].append(member.tensor)
    return list(groups.values())


def _safe_arg(value):
    if value is None or type(value) in (bool, int, str):
        return value
    if type(value) is float and math.isfinite(value):
        return value
    if isinstance(value, (list, tuple)) and len(value) <= 16 and all(
        type(v) in (int, float) and math.isfinite(v) for v in value
    ):
        return tuple(value)
    raise ValueError("only simple JSON scalars and short numeric argument lists are allowed")


def resolve_adafactor():
    try:
        from transformers.optimization import Adafactor
        return Adafactor
    except ImportError:
        from .adafactor import Adafactor
        return Adafactor


def build_optimizer(network: Network, cfg: dict, trusted: Mapping | None = None) -> torch.optim.Optimizer:
    """Resolve established implementations without importing code named in a preset."""
    groups = parameter_groups(network, cfg)
    options = cfg["args"]
    if (not isinstance(options, dict) or {"lr", "params", "weight_decay"} & options.keys()
            or any(not isinstance(k, str) or not k.isidentifier() or k.startswith("_") for k in options)):
        raise ValueError("optimizer.args cannot override parameter groups or rates")
    options = {k: _safe_arg(v) for k, v in options.items()}
    name = cfg["type"]
    registry = {"automagic3": Automagic3, "automagic2": Automagic2, "adamw": torch.optim.AdamW,
                "adam": torch.optim.Adam, "sgd": torch.optim.SGD, "radam": torch.optim.RAdam,
                "rmsprop": torch.optim.RMSprop, "automagic": Automagic, "lion": Lion, "came": CAME,
                "adamw_schedulefree": ScheduleFreeAdamW, "ademamix": AdEMAMix,
                "cautious_adamw": CautiousAdamW, "compass": Compass, "sophia": Sophia}
    if name in ("adafactor", "stelaxis_train.optimizers.Adafactor"):
        registry["adafactor"] = resolve_adafactor()
        registry["stelaxis_train.optimizers.Adafactor"] = registry["adafactor"]
    if name in ("muon", "adopt", "soap", "ranger"):
        try:
            from pytorch_optimizer import Muon, ADOPT, SOAP, Ranger
        except ImportError as exc:
            raise ValueError("selected optimizer requires pytorch-optimizer >= 4.1.1") from exc
        registry.update(muon=Muon, adopt=ADOPT, soap=SOAP, ranger=Ranger)
    for cls in tuple(registry.values()):
        if cls.__module__.startswith("torch.optim."):
            registry["torch.optim." + cls.__name__] = cls
        else:
            registry["stelaxis_train.optimizers." + cls.__name__] = cls
    if name == "prodigy_schedulefree":
        from prodigyplus import ProdigyPlusScheduleFree
        if options.get("use_schedulefree", True) is not True:
            raise ValueError("prodigy_schedulefree requires a schedule-free update")
        registry[name] = ProdigyPlusScheduleFree
    if name in ("prodigy8bit", "stelaxis_train.optimizers.Prodigy8bit"):
        from .prodigy8 import Prodigy8bit
        registry["prodigy8bit"] = Prodigy8bit
        registry["stelaxis_train.optimizers.Prodigy8bit"] = Prodigy8bit
    if name == "prodigy":
        from prodigyopt import Prodigy
        registry[name] = Prodigy
    if name == "dadapt_adagrad":
        from dadaptation import DAdaptAdaGrad
        registry[name] = DAdaptAdaGrad
    if name in ("dadapt_adam", "dadapt_lion"):
        from dadaptation import DAdaptAdam
        registry["dadapt_adam"] = DAdaptAdam
        if name == "dadapt_lion":
            from dadaptation import DAdaptLion
            registry[name] = DAdaptLion
    if name in ("adamw8bit", "adam8bit", "lion8bit", "ademamix8bit"):
        if any(m.tensor.device.type != "cuda" for m in network.members.values()):
            raise ValueError("8-bit optimizers require CUDA and bitsandbytes; select adamw for CPU")
        import bitsandbytes.optim as bnb
        cls = {"adamw8bit": "AdamW8bit", "adam8bit": "Adam8bit", "lion8bit": "Lion8bit",
               "ademamix8bit": "AdEMAMix8bit"}[name]
        registry[name] = getattr(bnb, cls)
    # Bespoke algorithms can be registered by trusted host code, never by imported JSON.
    implementation = registry.get(name) or (trusted or {}).get(name)
    optimizer = create(implementation, name, groups, cfg, options)
    if callable(getattr(optimizer, "train", None)):
        optimizer.train()
    return optimizer
