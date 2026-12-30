"""Boundary validation and normalization for the shared training loop."""
from __future__ import annotations

import math
import re
from copy import deepcopy
from pathlib import Path


def positive_int(value, field: str, minimum: int = 1) -> int:
    if type(value) is not int or value < minimum:
        raise ValueError(f"invalid integer: {field}")
    return value


def number(value, field: str, *, zero: bool = False) -> float:
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0 or not zero and not value:
        raise ValueError(f"invalid value: {field}")
    return float(value)


def probability(value, field: str, *, allow_one=True) -> float:
    val = number(value, field, zero=True)
    if val > 1 or not allow_one and val == 1:
        raise ValueError(f"invalid proportion: {field}")
    return val


def safe_name(name: str) -> str:
    if not isinstance(name, str) or re.fullmatch(r"[\w.-]{1,80}", name) is None or name in (".", ".."):
        raise ValueError("invalid jobName")
    if name.startswith(".") or name.endswith("."):
        raise ValueError("invalid jobName")
    return name


def _section(cfg: dict, name: str, **defaults) -> dict:
    raw = cfg.get(name, {})
    if not isinstance(raw, dict):
        raise ValueError(f"invalid section: {name}")
    result = defaults | raw
    for key, default in defaults.items():
        if type(default) is bool and type(result[key]) is not bool:
            raise ValueError(f"invalid boolean: {name}.{key}")
    cfg[name] = result
    return result


def prepare(config: dict, batches) -> dict:
    if not isinstance(config, dict):
        raise TypeError("training config must be a mapping")
    cfg = deepcopy(config)
    if cfg.get("schemaVersion", 3) != 3 or cfg.get("mode", "engine") != "engine":
        raise ValueError("the built-in trainer requires an engine v3 configuration")
    if cfg.get("outputFormat", "safetensors") not in ("safetensors", "diffusers", "kohya"):
        raise ValueError("unknown export format")
    if cfg.get("outputFormat") == "kohya" and cfg.get("network", {}).get("type", "lora") not in ("lora", "locon"):
        raise ValueError("Kohya export requires LoRA or LoCon")
    if cfg.get("outputFormat") == "diffusers" and cfg.get("network", {}).get("type", "lora") != "lora":
        raise ValueError("Diffusers adapter export requires linear LoRA")
    if cfg.get("resumeStatePath") and cfg.get("initWeightsPath"):
        raise ValueError("initWeightsPath and resumeStatePath are mutually exclusive")
    for name in ("resumeStatePath", "initWeightsPath"):
        if cfg.get(name) and not isinstance(cfg[name], (str, Path)):
            raise ValueError(f"invalid {name}")
    cfg["jobName"] = safe_name(cfg.get("jobName", "train_job"))
    if cfg.get("seed") is not None and positive_int(cfg["seed"], "seed", 0) > 2147483647:
        raise ValueError("seed out of range")
    if type(cfg.get("deterministic", False)) is not bool:
        raise ValueError("invalid deterministic flag")
    cfg["gradAccum"] = positive_int(cfg.get("gradAccum", 4), "gradAccum")
    cfg["batchSize"] = positive_int(cfg.get("batchSize", 1), "batchSize")
    mode = cfg.get("horizonMode", "steps")
    if mode not in ("steps", "epochs"):
        raise ValueError("invalid horizonMode")
    count = getattr(batches, "batches_per_epoch", None)
    if count is not None:
        positive_int(count, "batches_per_epoch")
    if mode == "epochs":
        if count is None:
            raise ValueError("epoch training requires batches_per_epoch")
        cfg["steps"] = math.ceil(positive_int(cfg.get("epochs", 10), "epochs") * count / cfg["gradAccum"])
    else:
        cfg["steps"] = positive_int(cfg.get("steps", 2000), "steps")
    for attr in ("__next__", "state_dict", "load_state_dict"):
        if not callable(getattr(batches, attr, None)):
            raise TypeError(f"batch source must implement {attr}")
    network = _section(cfg, "network", type="lora", linearDim=32, linearAlpha=32, convDim=0, convAlpha=0,
                       trainMain=True, trainTextEncoder=False, trainTextEncoder2=False, networkDropout=0,
                       rankDropout=0, moduleDropout=0, blockDims={}, blockWeights={}, blockLrMultipliers={},
                       includePatterns=[], excludePatterns=[], freezeSchedule=[])
    for field in ("networkDropout", "rankDropout", "moduleDropout"):
        probability(network[field], field, allow_one=False)
    positive_int(network["linearDim"], "linearDim")
    positive_int(network["convDim"], "convDim", 0)
    number(network["linearAlpha"], "linearAlpha")
    number(network["convAlpha"], "convAlpha", zero=not network["convDim"])
    opt = _section(cfg, "optimizer", type="adamw", lr=1e-4, weightDecay=0.01, maxGradNorm=1.0, args={})
    for field in ("weightDecay", "maxGradNorm"):
        number(opt[field], field, zero=True)
    number(opt["lr"], "lr")
    number(opt.get("gradExplodeThreshold", 10), "gradExplodeThreshold")
    number(cfg.get("diffusion", {}).get("regLossWeight", 1.), "regLossWeight", zero=True)
    for field in ("unetLr", "textEncoderLr", "textEncoder2Lr", "loraPlusLrRatio"):
        if opt.get(field) is not None:
            number(opt[field], field)
    _section(cfg, "scheduler", type="constant", warmupSteps=0, warmupRatio=None, numCycles=1,
             power=1.0, minLrRatio=0.0, piecewisePoints=[])
    _section(cfg, "diffusion")
    runtime = _section(cfg, "runtime", mixedPrecision="fp32", savePrecision="fp32", distributedMode="single")
    from .workers import strategy
    strategy(runtime)
    if runtime.get("loraPrecision", "fp32") not in ("fp32", "fp16", "bf16"):
        raise ValueError("unsupported trainable parameter precision")
    if runtime.get("quantizeBackend", "auto") not in ("auto", "torchao", "bitsandbytes", "emulated"):
        raise ValueError("unsupported quantization backend")
    if runtime.get("cpuOffload") and (runtime["distributedMode"] == "deepspeed" or opt["type"] not in
            ("adamw", "adam", "sgd", "radam", "rmsprop", "automagic", "automagic2", "lion", "came",
             "ademamix", "cautious_adamw", "compass", "sophia", "adafactor")):
        raise ValueError("optimizer state streaming requires independent per-parameter updates")
    if runtime.get("mixedPrecision") == "fp16" and runtime.get("loraPrecision") == "fp16":
        raise ValueError("CUDA gradient scaling requires FP32 or BF16 adapter master weights")
    if runtime["mixedPrecision"] not in ("fp32", "fp16", "bf16"):
        raise ValueError("unsupported mixed precision")
    if runtime["savePrecision"] not in ("fp32", "fp16", "bf16", "fp8"):
        raise ValueError("unsupported export precision")
    sampling = _section(cfg, "sampling", enabled=False, every=500, intervalUnit="steps", prompts=[],
                        steps=20, guidanceScale=4.0, seed=42, width=1024, height=1024, useEma=False)
    positive_int(sampling["every"], "sampling.every")
    if sampling["intervalUnit"] not in ("steps", "epochs"):
        raise ValueError("invalid sampling interval")
    save = _section(cfg, "saving", saveState=True, saveStateOnEnd=True, saveEverySteps=250, saveEveryEpochs=0,
                    maxSavesToKeep=4, metadata={})
    for field in ("saveEverySteps", "saveEveryEpochs", "maxSavesToKeep"):
        positive_int(save[field], field, 0)
    if count is None and (save["saveEveryEpochs"] or sampling["enabled"] and sampling["intervalUnit"] == "epochs"):
        raise ValueError("epoch intervals require batches_per_epoch")
    ema = _section(save, "ema", enabled=False, decay=0.99)
    probability(ema["decay"], "ema.decay")
    if sampling["useEma"] and not ema["enabled"]:
        raise ValueError("EMA sampling requires EMA training")
    if save.get("postExportCommand"):
        raise ValueError("post-export commands require a host hook executor")
    return cfg
