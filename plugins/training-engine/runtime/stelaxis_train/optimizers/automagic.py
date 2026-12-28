"""Per-coordinate learning rates with factored second moments."""
from __future__ import annotations

import math
import torch


class Automagic(torch.optim.Optimizer):
    def __init__(self, params, lr=1e-4, weight_decay=0., min_lr=1e-7, max_lr=1e-3,
                 lr_bump=1e-6, clip_threshold=1., decay_rate=-0.8, eps=(1e-30, 1e-3), beta2=None):
        if not 0 < min_lr <= max_lr or lr_bump < 0 or clip_threshold <= 0 or decay_rate >= 0:
            raise ValueError("invalid Automagic bounds or decay")
        if beta2 is not None and not 0 <= beta2 < 1:
            raise ValueError("invalid beta2")
        floor = eps[0] if isinstance(eps, (tuple, list)) else eps
        if not math.isfinite(floor) or floor <= 0:
            raise ValueError("invalid Automagic epsilon")
        super().__init__(params, dict(lr=lr, weight_decay=weight_decay, min_lr=min_lr, max_lr=max_lr,
                                      lr_bump=lr_bump, clip_threshold=clip_threshold, decay_rate=decay_rate,
                                      eps=floor, beta2=beta2))

    @staticmethod
    def _normalize(grad, state, group):
        count = state["step"]
        mix = count ** group["decay_rate"] if group["beta2"] is None else 1 - group["beta2"]
        power = grad.square().add_(group["eps"])

        def smooth(name, sample):
            if name not in state:
                state[name] = torch.zeros_like(sample)
            return state[name].lerp_(sample, mix)

        if grad.ndim < 2:
            update = grad * smooth("power", power).rsqrt()
        else:
            rows = smooth("rows", power.mean(dim=-1))
            columns = smooth("columns", power.mean(dim=-2))
            row_scale = (rows.mean(dim=-1, keepdim=True) / rows).sqrt()
            update = grad * row_scale.unsqueeze(-1) * columns.rsqrt().unsqueeze(-2)
        rms = update.square().mean().sqrt()
        return update / (rms / group["clip_threshold"]).clamp_min(1.)

    @torch.no_grad()
    def step(self, closure=None):
        result = None
        if closure is not None:
            with torch.enable_grad():
                result = closure()
        for group in self.param_groups:
            lr = group["lr"]
            for tensor in group["params"]:
                if tensor.grad is None or tensor.numel() == 0:
                    continue
                if tensor.grad.is_sparse:
                    raise ValueError("Automagic requires dense gradients")
                state = self.state[tensor]
                state["step"] = state.get("step", 0) + 1
                delta = self._normalize(tensor.grad.float(), state, group)
                signs = delta.sign()
                if "rates" in state:
                    # Follow both scheduled and interactive group changes without resetting the learned differences.
                    rates = state["rates"] + (lr - state["base"])
                    rates.add_(signs * state["signs"], alpha=group["lr_bump"])
                else:
                    rates = torch.full_like(delta, lr)
                rates.clamp_(group["min_lr"], group["max_lr"])
                state.update(rates=rates, signs=signs, base=lr)
                if lr > 0:
                    tensor.mul_(1 - group["weight_decay"] * lr)
                    tensor.add_((delta * rates).to(tensor.dtype), alpha=-1.)
        return result
