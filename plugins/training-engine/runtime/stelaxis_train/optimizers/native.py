"""Standalone tensor optimizers. Accumulators stay in FP32 for reduced-precision parameters."""
from __future__ import annotations

import math

import torch
from torch.optim import Optimizer

from ..training_options import number, probability, positive_int


def _betas(values, count):
    if len(values) != count:
        raise ValueError("wrong number of optimizer betas")
    return tuple(probability(v, "beta", allow_one=False) for v in values)


def _gradient(p):
    if p.grad.is_sparse or p.grad.is_complex():
        raise TypeError("expected a dense real gradient")
    return p.grad.detach().float()


def _run(closure):
    with torch.enable_grad():
        return closure() if closure is not None else None


def _load_fp32_slots(optimizer, loader, checkpoint, slot_names):
    """PyTorch casts optimizer tensors to parameter dtype; FP32 slots are bound separately."""
    states = checkpoint["state"]
    tensors = {index: {key: value for key, value in row.items() if key in slot_names}
               for index, row in states.items()}
    filtered = {index: {key: value for key, value in row.items() if key not in slot_names}
                for index, row in states.items()}
    result = loader({**checkpoint, "state": filtered})
    for group, saved in zip(optimizer.param_groups, checkpoint["param_groups"], strict=True):
        for param, index in zip(group["params"], saved["params"], strict=True):
            for name, tensor in tensors.get(index, {}).items():
                if not isinstance(tensor, torch.Tensor):
                    raise ValueError("invalid FP32 optimizer slot")
                optimizer.state[param][name] = tensor.to(device=param.device, dtype=torch.float32, copy=True)
    return result


class Lion(Optimizer):
    def __init__(self, params, lr=1e-4, betas=(0.9, 0.99), weight_decay=0):
        super().__init__(params, dict(lr=lr, betas=_betas(betas, 2), weight_decay=weight_decay))

    @torch.no_grad()
    def step(self, closure=None):
        loss = _run(closure)
        for group in self.param_groups:
            lr, (momentum, smooth) = group["lr"], group["betas"]
            for p in group["params"]:
                if p.grad is None:
                    continue
                grad = _gradient(p)
                state = self.state[p]
                if not state:
                    state["exp_avg"] = torch.zeros_like(grad)
                avg = state["exp_avg"]
                direction = torch.lerp(avg, grad, 1 - momentum).sign_()
                p.mul_(1 - lr * group["weight_decay"]).add_(direction, alpha=-lr)
                avg.lerp_(grad, 1 - smooth)
        return loss


def _factor_rms(state, prefix, values, beta, step):
    correction = 1 - beta ** step if step > 0 else 1.
    if values.ndim < 2:
        if prefix not in state:
            state[prefix] = torch.zeros_like(values)
        return (state[prefix].lerp_(values, 1 - beta) / correction).rsqrt()
    row, col = prefix + "_row", prefix + "_col"
    if row not in state:
        state[row] = values.new_zeros(values.shape[:-1])
        state[col] = values.new_zeros((*values.shape[:-2], values.shape[-1]))
    r = state[row].lerp_(values.mean(dim=-1), 1 - beta)
    c = state[col].lerp_(values.mean(dim=-2), 1 - beta)
    a = (r / r.mean(dim=-1, keepdim=True)).rsqrt().unsqueeze(-1)
    # Row normalization cancels its own correction; the column still supplies the scale.
    return a * (c / correction).rsqrt().unsqueeze(-2)


class CAME(Optimizer):
    """Confidence-guided adaptive memory-efficient optimization with factored moments."""
    def __init__(self, params, lr=1e-3, betas=(0.9, 0.999, 0.9999), eps=(1e-30, 1e-16),
                 clip_threshold=1.0, weight_decay=0):
        if len(eps) != 2:
            raise ValueError("CAME needs two epsilons")
        settings = dict(lr=lr, betas=_betas(betas, 3), eps=tuple(number(e, "eps") for e in eps),
                        threshold=number(clip_threshold, "clip_threshold"), weight_decay=weight_decay)
        super().__init__(params, settings)

    def load_state_dict(self, checkpoint):
        return _load_fp32_slots(self, super().load_state_dict, checkpoint, {
            "exp_avg", "second", "second_row", "second_col", "residual_row", "residual_col",
        })

    @torch.no_grad()
    def step(self, closure=None):
        loss = _run(closure)
        for group in self.param_groups:
            b1, b2, b3 = group["betas"]
            e1, e2 = group["eps"]
            for p in group["params"]:
                if p.grad is None:
                    continue
                grad = _gradient(p)
                state = self.state[p]
                if "exp_avg" not in state:
                    state["exp_avg"] = torch.zeros_like(grad)
                    state["step"] = 0
                # Older receipts have moments but no counter. Keep their warmed statistics.
                count = state.get("step", -1)
                state["step"] = count = count + 1 if count >= 0 else -1
                update = grad * _factor_rms(state, "second", grad.square() + e1, b2, count)
                update.div_((update.square().mean().sqrt() / group["threshold"]).clamp(min=1))
                accumulated = state["exp_avg"].lerp_(update, 1 - b1)
                mean = accumulated / (1 - b1 ** count if count > 0 else 1.)
                if grad.ndim > 1:
                    # The confidence signal is the innovation against the uncorrected EMA.
                    residual = (update - accumulated).square() + e2
                    update = mean * _factor_rms(state, "residual", residual, b3, count)
                else:
                    update = mean
                lr = group["lr"]
                p.mul_(1 - lr * group["weight_decay"]).add_(update, alpha=-lr)
        return loss


class ScheduleFreeAdamW(Optimizer):
    """Keep interpolation weights during training and expose averaged weights for export."""
    def __init__(self, params, lr=0.0025, betas=(0.9, 0.999), eps=1e-8, weight_decay=0,
                 warmup_steps=0, r=0.0, weight_lr_power=2.0, external_warmup_steps=0):
        pair = _betas(betas, 2)
        if not pair[0] or not math.isfinite(r):
            raise ValueError("invalid schedule-free momentum or averaging power")
        options = dict(lr=lr, betas=pair, eps=number(eps, "eps"), weight_decay=weight_decay,
                       warmup_steps=positive_int(warmup_steps, "warmup_steps", 0), r=r,
                       external_warmup_steps=positive_int(external_warmup_steps, "external_warmup_steps", 0),
                       weight_lr_power=number(weight_lr_power, "weight_lr_power", zero=True),
                       k=0, lr_max=0.0, total_weight=0.0, training=True)
        super().__init__(params, options)

    def configure_external_warmup(self, steps):
        count = positive_int(steps, "external_warmup_steps", 0)
        for group in self.param_groups:
            group["external_warmup_steps"] = count

    def load_state_dict(self, checkpoint):
        return _load_fp32_slots(self, super().load_state_dict, checkpoint, {"z", "exp_avg_sq"})

    @torch.no_grad()
    def _mode(self, training: bool):
        for group in self.param_groups:
            if group["training"] == training:
                continue
            beta = group["betas"][0]
            for p in group["params"]:
                state = self.state.get(p)
                if state:
                    weight = 1 - beta if training else 1 - 1 / beta
                    p.copy_(torch.lerp(p.float(), state["z"], weight))
            group["training"] = training
        return self

    def train(self):
        return self._mode(True)

    def eval(self):
        return self._mode(False)

    @torch.no_grad()
    def step(self, closure=None):
        loss = _run(closure)
        for group in self.param_groups:
            if not group["training"]:
                raise RuntimeError("schedule-free step called while evaluating")
            beta, second = group["betas"]
            k = group["k"] + 1
            warmup = 0 if group.get("external_warmup_steps", 0) else group["warmup_steps"]
            rate = group["lr"] * min(1, k / max(1, warmup))
            group["lr_max"] = max(group["lr_max"], rate)
            weight = k ** group["r"] * group["lr_max"] ** group["weight_lr_power"]
            group["total_weight"] += weight
            coefficient = weight / group["total_weight"] if group["total_weight"] else 0.0
            for p in group["params"]:
                if p.grad is None:
                    continue
                grad = _gradient(p)
                state = self.state[p]
                if not state:
                    state["z"] = p.detach().float().clone()
                    state["exp_avg_sq"] = torch.zeros_like(grad)
                z = state["z"]
                second_avg = state["exp_avg_sq"].lerp_(grad.square(), 1 - second)
                denom = (second_avg / (1 - second**k)).sqrt_().add_(group["eps"])
                delta = grad / denom + p.detach().float() * group["weight_decay"]
                y = torch.lerp(p.float(), z, coefficient)
                p.copy_(y.add_(delta, alpha=rate * (beta * (1 - coefficient) - 1)))
                z.add_(delta, alpha=-rate)
            group["k"] = k
        return loss
