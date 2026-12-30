"""Mixed precision variants with one explicit optimizer update per effective batch.

Equations adapted from Liuhong99/Sophia (sophia.py), kyleliang919/C-Optim (c_adamw.py)
and derrian-distro/LoRAEasyCustomOptimizer (compass.py). AdEMAMix uses fixed alpha
and a separate slow first moment.

MIT License

Copyright (c) 2023 Hong Liu
Copyright (c) 2024 Kaizhao Liang
Copyright (c) 2026 derrian-distro

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""
from __future__ import annotations

import math
import torch

from .native import _betas, _gradient, _load_fp32_slots, _run
from ..training_options import number, positive_int


class _Moments(torch.optim.Optimizer):
    def __init__(self, params, lr, weight_decay, betas, eps, **kw):
        super().__init__(params, dict(lr=number(lr, "lr"), weight_decay=number(weight_decay, "decay", zero=True),
                                     betas=betas, eps=number(eps, "epsilon"), **kw))

    def load_state_dict(self, state_dict):
        return _load_fp32_slots(self, super().load_state_dict, state_dict, {"first", "second", "slow"})

    @torch.no_grad()
    def step(self, closure=None):
        loss = _run(closure)
        for group in self.param_groups:
            for p in group["params"]:
                if p.grad is None:
                    continue
                state = self.state[p]
                if not state:
                    state.update(step=0, first=torch.zeros_like(p, dtype=torch.float32),
                                 second=torch.zeros_like(p, dtype=torch.float32))
                state["step"] += 1
                g = _gradient(p)
                m = state["first"].lerp_(g, 1 - group["betas"][0])
                direction, rate = self.direction(g, m, state, group)
                value = p.float()
                if group["weight_decay"]:
                    value.mul_(1 - rate * group["weight_decay"])
                value.add_(direction, alpha=-rate)
                if value is not p:
                    p.copy_(value)
        return loss

    @staticmethod
    def denominator(g, state, group):
        beta2 = group["betas"][1]
        v = state["second"].mul_(beta2).addcmul_(g, g, value=1-beta2)
        return v.sqrt().div_(math.sqrt(1 - beta2 ** state["step"])).add_(group["eps"])


class Compass(_Moments):
    def __init__(self, params, lr=1e-4, weight_decay=0., betas=(.99, .999), eps=1e-8, amp_fac=2.):
        super().__init__(params, lr, weight_decay, _betas(betas, 2), eps, amp_fac=number(amp_fac, "amp_fac", zero=True))

    def direction(self, g, m, state, group):
        amplified = g.add(m, alpha=group["amp_fac"])
        step_lr = group["lr"] / (1 - group["betas"][0] ** state["step"])
        return amplified.div_(self.denominator(amplified, state, group)), step_lr


class CautiousAdamW(_Moments):
    def __init__(self, params, lr=1e-4, weight_decay=.01, betas=(.9, .999), eps=1e-8):
        super().__init__(params, lr, weight_decay, _betas(betas, 2), eps)

    def direction(self, g, m, state, group):
        mask = (g * m > 0).float()
        mask.div_(mask.mean().clamp_min_(1e-3))
        corrected = m.div(1 - group["betas"][0] ** state["step"])
        return corrected.mul_(mask).div_(self.denominator(g, state, group)), group["lr"]


class AdEMAMix(_Moments):
    def __init__(self, params, lr=1e-4, weight_decay=0., betas=(.9, .999, .9999), eps=1e-8, alpha=5.):
        super().__init__(params, lr, weight_decay, _betas(betas, 3), eps, alpha=number(alpha, "alpha", zero=True))

    def direction(self, g, m, state, group):
        if "slow" not in state:
            state["slow"] = torch.zeros_like(m)
        slow = state["slow"].lerp_(g, 1 - group["betas"][2])
        fast = m.div(1 - group["betas"][0] ** state["step"])
        return fast.add_(slow, alpha=group["alpha"]).div_(self.denominator(g, state, group)), group["lr"]


class Sophia(_Moments):
    """Sophia-G update with a periodic empirical-Fisher estimate from diffusion batch gradients."""
    def __init__(self, params, lr=1e-4, weight_decay=0., betas=(.965, .99), rho=.04, k=10, batch_size=1):
        super().__init__(params, lr, weight_decay, _betas(betas, 2), 1e-15, rho=number(rho, "rho"),
                         k=positive_int(k, "k"), batch_size=positive_int(batch_size, "batch_size"))

    def direction(self, g, m, state, group):
        estimate = state["second"]
        if (state["step"]-1) % group["k"] == 0:
            beta2 = group["betas"][1]
            estimate.mul_(beta2).addcmul_(g, g, value=1-beta2)
        denom = estimate.mul(group["rho"] * group["batch_size"]).add_(group["eps"])
        return m.div(denom).clamp_(-1., 1.), group["lr"]
