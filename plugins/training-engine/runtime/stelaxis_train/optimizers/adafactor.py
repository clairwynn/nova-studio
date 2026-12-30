"""Pure-PyTorch Adafactor fallback when transformers.optimization.Adafactor is unavailable."""
from __future__ import annotations

import math
import torch

from .native import _load_fp32_slots, _run
from ..training_options import number


class Adafactor(torch.optim.Optimizer):
    """Memory-efficient adaptive learning rate optimizer (Shazeer & Stern, 2018)."""

    def __init__(
        self,
        params,
        lr: float | None = None,
        eps: tuple[float, float] = (1e-30, 1e-3),
        clip_threshold: float = 1.0,
        decay_rate: float = -0.8,
        beta1: float | None = None,
        weight_decay: float = 0.0,
        scale_parameter: bool = True,
        relative_step: bool = True,
        warmup_init: bool = False,
    ):
        if lr is not None and relative_step:
            raise ValueError("Cannot combine manual lr and relative_step options")
        if warmup_init and not relative_step:
            raise ValueError("warmup_init requires relative_step=True")
        if lr is not None:
            lr = number(lr, "lr", zero=True)
        if not (isinstance(eps, (tuple, list)) and len(eps) == 2):
            raise ValueError("eps must be a 2-tuple")
        eps = (number(eps[0], "eps[0]"), number(eps[1], "eps[1]"))
        clip_threshold = number(clip_threshold, "clip_threshold")
        weight_decay = number(weight_decay, "weight_decay", zero=True)
        if type(decay_rate) not in (int, float) or not math.isfinite(decay_rate) or decay_rate > 0:
            raise ValueError("decay_rate must be a non-positive finite number")
        if beta1 is not None and (type(beta1) not in (int, float) or not 0.0 <= beta1 < 1.0):
            raise ValueError("beta1 must be in [0, 1)")
        defaults = dict(
            lr=lr, eps=eps, clip_threshold=clip_threshold, decay_rate=float(decay_rate),
            beta1=float(beta1) if beta1 is not None else None, weight_decay=weight_decay,
            scale_parameter=bool(scale_parameter), relative_step=bool(relative_step),
            warmup_init=bool(warmup_init),
        )
        super().__init__(params, defaults)

    def load_state_dict(self, state_dict):
        return _load_fp32_slots(
            self, super().load_state_dict, state_dict,
            {"exp_avg", "exp_avg_sq", "exp_avg_sq_row", "exp_avg_sq_col"},
        )

    @staticmethod
    def _get_lr(group: dict, state: dict) -> float:
        rel_step_sz = group["lr"]
        if group["relative_step"]:
            min_step = 1e-6 * state["step"] if group["warmup_init"] else 1e-2
            rel_step_sz = min(min_step, 1.0 / math.sqrt(state["step"]))
        param_scale = 1.0
        if group["scale_parameter"]:
            param_scale = max(group["eps"][1], state["RMS"])
        return param_scale * rel_step_sz

    @staticmethod
    def _rms(tensor: torch.Tensor) -> float:
        return 0.0 if tensor.numel() == 0 else tensor.norm(2).item() / math.sqrt(tensor.numel())

    @staticmethod
    def _approx_sq_grad(exp_avg_sq_row: torch.Tensor, exp_avg_sq_col: torch.Tensor) -> torch.Tensor:
        r_denom = exp_avg_sq_row.mean(dim=-1, keepdim=True).clamp_min(1e-30)
        r_factor = (exp_avg_sq_row / r_denom).clamp_min(1e-30).rsqrt_().unsqueeze(-1)
        c_factor = exp_avg_sq_col.clamp_min(1e-30).unsqueeze(-2).rsqrt()
        return torch.mul(r_factor, c_factor)

    @torch.no_grad()
    def step(self, closure=None):
        loss = _run(closure)
        for group in self.param_groups:
            for p in group["params"]:
                if p.grad is None:
                    continue
                grad = p.grad.detach()
                if grad.is_sparse:
                    raise RuntimeError("Adafactor does not support sparse gradients")
                grad = grad.float()
                param_fp32 = p.detach().float()
                factored = len(grad.shape) >= 2
                state = self.state[p]
                if not state:
                    state["step"] = 0
                    state["RMS"] = 0.0
                    if group["beta1"] is not None:
                        state["exp_avg"] = torch.zeros_like(grad)
                    if factored:
                        state["exp_avg_sq_row"] = torch.zeros(grad.shape[:-1], dtype=torch.float32, device=grad.device)
                        state["exp_avg_sq_col"] = torch.zeros(
                            grad.shape[:-2] + grad.shape[-1:], dtype=torch.float32, device=grad.device
                        )
                    else:
                        state["exp_avg_sq"] = torch.zeros_like(grad)
                state["step"] += 1
                state["RMS"] = self._rms(param_fp32)
                lr = self._get_lr(group, state)
                beta2t = 1.0 - math.pow(state["step"], group["decay_rate"])
                update = (grad * grad) + group["eps"][0]
                if factored:
                    exp_avg_sq_row = state["exp_avg_sq_row"]
                    exp_avg_sq_col = state["exp_avg_sq_col"]
                    exp_avg_sq_row.mul_(beta2t).add_(update.mean(dim=-1), alpha=1.0 - beta2t)
                    exp_avg_sq_col.mul_(beta2t).add_(update.mean(dim=-2), alpha=1.0 - beta2t)
                    update = self._approx_sq_grad(exp_avg_sq_row, exp_avg_sq_col)
                    update.mul_(grad)
                else:
                    exp_avg_sq = state["exp_avg_sq"]
                    exp_avg_sq.mul_(beta2t).add_(update, alpha=1.0 - beta2t)
                    update = exp_avg_sq.clamp_min(1e-30).rsqrt().mul_(grad)
                update.div_(max(1.0, self._rms(update) / group["clip_threshold"]))
                if group["beta1"] is not None:
                    exp_avg = state["exp_avg"]
                    exp_avg.mul_(group["beta1"]).add_(update, alpha=1.0 - group["beta1"])
                    update = exp_avg
                update.mul_(lr)
                if group["weight_decay"]:
                    param_fp32.mul_(1.0 - group["weight_decay"] * lr)
                param_fp32.add_(update, alpha=-1.0)
                if param_fp32 is not p:
                    p.copy_(param_fp32)
        return loss
