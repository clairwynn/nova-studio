"""Block-quantized Prodigy, using the adaptation equations of prodigyopt 1.1.2."""
from __future__ import annotations

import math

import torch
from prodigyopt import Prodigy

_SLOTS = ("s", "p0", "exp_avg", "exp_avg_sq")
_MASTER = "master"
_WIDTH = 256


def _pack(value, *, positive=False):
    flat = value.detach().float().reshape(-1)
    rows = torch.nn.functional.pad(flat, (0, (-flat.numel()) % _WIDTH)).reshape(-1, _WIDTH)
    peak = rows.amax(1, keepdim=True) if positive else rows.abs().amax(1, keepdim=True)
    levels = 255 if positive else 127
    scale = torch.where(peak > 0, (peak / levels).clamp_min(torch.finfo(torch.float32).tiny), 1.)
    low, dtype = (0, torch.uint8) if positive else (-levels, torch.int8)
    code = (rows / scale).round().clamp_(low, levels).to(dtype)
    return {"code": code.flatten()[:flat.numel()].contiguous().reshape(value.shape), "scale": scale}


def _restore(entry, *, positive=False):
    code, scale = entry["code"], entry["scale"]
    allowed = (torch.uint8, torch.int8) if positive else (torch.int8,)
    length = code.numel()
    if (not length or code.dtype not in allowed or scale.dtype != torch.float32
            or scale.shape != ((length + _WIDTH - 1) // _WIDTH, 1)):
        raise ValueError("invalid Prodigy block state")
    rows = torch.nn.functional.pad(code.flatten(), (0, (-length) % _WIDTH)).reshape(-1, _WIDTH)
    return rows.float().mul_(scale).flatten()[:length].reshape(code.shape)


class Prodigy8bit(Prodigy):
    """Keep the reduction global and materialize FP32 moments only for the current parameter."""

    def load_state_dict(self, state_dict):
        # PyTorch normally casts optimizer slots to the model parameter's dtype.
        dedicated = (*_SLOTS, _MASTER)
        payloads = {index: {key: value for key, value in row.items() if key in dedicated}
                    for index, row in state_dict["state"].items()}
        slots = {index: {key: value for key, value in row.items() if key not in dedicated}
                 for index, row in state_dict["state"].items()}
        result = super().load_state_dict({**state_dict, "state": slots})
        for group, loaded in zip(self.param_groups, state_dict["param_groups"], strict=True):
            for parameter, index in zip(group["params"], loaded["params"], strict=True):
                state = self.state[parameter]
                for key, value in payloads.get(index, {}).items():
                    if key == _MASTER:
                        if not isinstance(value, torch.Tensor) or value.shape != parameter.shape:
                            raise ValueError("invalid Prodigy master parameter")
                        state[key] = value.detach().to(device=parameter.device, dtype=torch.float32, copy=True)
                        continue
                    packed = {name: tensor.to(parameter.device, copy=True) for name, tensor in value.items()}
                    if key == "exp_avg_sq" and packed["code"].dtype == torch.int8:
                        legacy = _restore(packed, positive=True)
                        if bool((legacy < 0).any()):
                            raise ValueError("negative legacy Prodigy second moment")
                        packed = _pack(legacy, positive=True)
                    state[key] = packed
        return result

    @staticmethod
    def _parameter_and_gradient(parameter, state, group, decouple):
        if parameter.grad.is_sparse or parameter.grad.is_complex() or parameter.is_complex():
            raise TypeError("Prodigy8bit requires dense real gradients and parameters")
        if parameter.dtype == torch.float32:
            master = parameter.detach()
        elif parameter.dtype in (torch.bfloat16, torch.float16):
            if _MASTER not in state:
                state[_MASTER] = parameter.detach().float()
            master = state[_MASTER]
        else:
            raise TypeError("Prodigy8bit supports float32, float16 and bfloat16 parameters")
        gradient = parameter.grad.detach().float()
        if group["weight_decay"] and not decouple:
            gradient = gradient.add(master, alpha=group["weight_decay"])
        return master, gradient

    def _measure(self, parameter, group, d, rate, beta3, decouple):
        state = self.state[parameter]
        master, grad = self._parameter_and_gradient(parameter, state, group, decouple)
        stride = group["slice_p"]
        selected = master.flatten()[::stride]
        sliced = grad.flatten()[::stride]
        new = "step" not in state
        if new:
            state["step"] = 0
            state["p0"] = _pack(selected if bool(selected.any()) else selected.new_zeros(()))
            cumulative = torch.zeros_like(selected)
        else:
            cumulative = _restore(state["s"])
        adaptation = d / group["d0"]
        if new:
            numerator = 0.
        else:
            delta = _restore(state["p0"]) - selected
            numerator = adaptation * rate * torch.dot(sliced, delta).item()
        warm_rate = d if group["safeguard_warmup"] else rate
        cumulative.mul_(beta3).add_(sliced, alpha=adaptation * warm_rate)
        denominator = cumulative.abs().sum().item()
        state["s"] = _pack(cumulative)
        return numerator, denominator

    def _update(self, parameter, group, d, new_d, rate, beta1, beta2, decouple, apply):
        state = self.state[parameter]
        master, grad = self._parameter_and_gradient(parameter, state, group, decouple)
        second = _restore(state["exp_avg_sq"], positive=True) if "exp_avg_sq" in state else torch.zeros_like(grad)
        second.mul_(beta2).addcmul_(grad, grad, value=d * d * (1 - beta2))
        mean = None
        if beta1:
            mean = _restore(state["exp_avg"]) if "exp_avg" in state else torch.zeros_like(grad)
            mean.mul_(beta1).add_(grad, alpha=d * (1 - beta1))
        if apply:
            denom = second.sqrt().add_(new_d * group["eps"])
            if decouple and group["weight_decay"]:
                master.mul_(1 - group["weight_decay"] * rate)
            master.addcdiv_(grad if mean is None else mean, denom, value=-rate * (new_d if mean is None else 1.))
            if _MASTER in state:
                parameter.copy_(master)
            state["step"] += 1
        state["exp_avg_sq"] = _pack(second, positive=True)
        if mean is not None:
            state["exp_avg"] = _pack(mean)

    @torch.no_grad()
    def step(self, closure=None):
        with torch.enable_grad():
            loss = closure() if closure is not None else None
        initial = self.param_groups[0]
        lr = max(group["lr"] for group in self.param_groups)
        if lr == 0:
            return loss
        if lr < 0 or any(group["lr"] not in (0., lr) for group in self.param_groups):
            raise RuntimeError("Prodigy8bit requires a shared positive LR across active groups")
        beta1, beta2 = initial["betas"]
        beta3 = math.sqrt(beta2) if initial["beta3"] is None else initial["beta3"]
        d, k = initial["d"], initial["k"] + 1
        rate = d * lr
        if initial["use_bias_correction"]:
            rate *= math.sqrt(1 - beta2 ** k) / (1 - beta1 ** k)
        decouple = initial["decouple"]
        active = [(group, parameter) for group in self.param_groups if group["lr"] > 0
                  for parameter in group["params"] if parameter.grad is not None and parameter.numel()]
        delta, denominator = 0., 0.
        for group, parameter in active:
            left, right = self._measure(parameter, group, d, rate, beta3, decouple)
            delta += left
            denominator += right

        if initial["fsdp_in_use"] or any(hasattr(p, "_fsdp_flattened") for _, p in active):
            ref = active[0][1] if active else initial["params"][0]
            reduced = torch.tensor([delta, denominator], dtype=torch.float64, device=ref.device)
            torch.distributed.all_reduce(reduced, op=torch.distributed.ReduceOp.SUM)
            delta, denominator = reduced.tolist()

        apply = denominator > 0
        planned = d
        if apply:
            numerator = beta3 * initial["d_numerator"] + delta
            inferred = initial["d_coef"] * numerator / denominator
            peak = max(initial["d_max"], inferred)
            if d == initial["d0"]:
                d_bound = max(d, inferred)
            else:
                d_bound = d
            planned = min(peak, d_bound * initial["growth_rate"])
            for group in self.param_groups:
                group.update(d_numerator=numerator, d_denom=denominator, d=planned,
                             d_hat=inferred, d_max=peak, k=group["k"] + 1)
        for group, parameter in active:
            self._update(parameter, group, d, planned, rate, beta1, beta2, decouple, apply)
        return loss
