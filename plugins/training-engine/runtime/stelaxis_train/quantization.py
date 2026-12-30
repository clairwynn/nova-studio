"""Optional device kernels for frozen transformer projections only."""
from __future__ import annotations

import copy
import re
import warnings

import torch
from torch import nn


def eligible(name, layer):
    if not re.search(r"(?:^|\.)(?:transformer_blocks|layers)\.\d+\.", name):
        return False
    if re.search(r"(?:embed|norm|lm_head|output_head|final_linear|classifier|time_proj|position)", name, re.I):
        return False
    return min(layer.in_features, layer.out_features) >= 16 and not (
        layer.in_features % 16 or layer.out_features % 16)


def _ao(layer, mode, device):
    from torchao import quantization as ao
    configurations = {"fp8": "Float8DynamicActivationFloat8WeightConfig",
                      "qfloat8": "Float8WeightOnlyConfig", "int8": "Int8WeightOnlyConfig"}
    if mode not in configurations:
        raise ValueError("unsupported torchao format")
    if mode == "fp8" and torch.cuda.get_device_capability(device) < (8, 9):
        raise ValueError("unsupported FP8 device")
    config = getattr(ao, configurations[mode])()
    wrapped = nn.Sequential(copy.deepcopy(layer).requires_grad_(False).to(device))
    ao.quantize_(wrapped, config)
    result = wrapped[0]
    if type(result.weight) in (nn.Parameter, torch.Tensor):
        raise RuntimeError("torchao did not replace the weight representation")
    return result


def _bnb(layer, mode, device):
    from bitsandbytes import nn as bnb
    args = (layer.in_features, layer.out_features, layer.bias is not None)
    if mode == "nf4":
        result = bnb.Linear4bit(*args, compute_dtype=layer.weight.dtype, quant_type="nf4")
    elif mode == "int8":
        result = bnb.Linear8bitLt(*args, has_fp16_weights=False)
    else:
        raise ValueError("unsupported bitsandbytes format")
    result.load_state_dict(layer.state_dict(), strict=True)
    return result.requires_grad_(False).to(device)


class KernelSelector:
    def __init__(self, runtime, device):
        self.requested = runtime.get("quantizeBackend", "auto")
        if self.requested not in ("auto", "torchao", "bitsandbytes", "emulated"):
            raise ValueError("unknown quantization backend")
        self.device = torch.device(device)
        self.attempted = set()
        self.failed = set()
        self.used = set()

    def replace(self, layer, mode, granularity, stream):
        if self.requested == "emulated":
            self.used.add("emulated")
            return None
        names = {"int8": ("bitsandbytes", "torchao"), "nf4": ("bitsandbytes",)}.get(mode, ("torchao",))
        if self.requested != "auto":
            names = (self.requested,)
        # Explicit per-axis scaling and streamed weights require a matching storage layout.
        if self.device.type == "cuda" and not stream and granularity == "tensor":
            for name in names:
                key = (name, layer.in_features, layer.out_features, layer.weight.dtype)
                if key in self.failed:
                    continue
                try:
                    candidate = (_ao if name == "torchao" else _bnb)(layer, mode, self.device)
                    if key not in self.attempted:
                        self._probe(candidate, layer.weight.dtype)
                        self.attempted.add(key)
                    self.used.add(name)
                    return candidate
                except torch.cuda.OutOfMemoryError:
                    raise
                except (ImportError, OSError, RuntimeError, TypeError, ValueError, AttributeError, AssertionError):
                    self.failed.add(key)
        if "emulated" not in self.used:
            warnings.warn(f"{mode}: no compatible {self.requested} kernel for this device or layout; "
                          "using emulated frozen weights", RuntimeWarning, stacklevel=2)
        self.used.add("emulated")
        return None

    def _probe(self, layer, dtype):
        # Inference-only kernels cannot be used when earlier adapters need input gradients.
        with torch.enable_grad():
            x = torch.ones((1, 16, layer.in_features), dtype=dtype, device=self.device, requires_grad=True)
            y = layer(x)
            grad, = torch.autograd.grad(y.float().sum(), x)
        if not (torch.isfinite(y).all() and torch.isfinite(grad).all()):
            raise ValueError("non-finite kernel probe")
