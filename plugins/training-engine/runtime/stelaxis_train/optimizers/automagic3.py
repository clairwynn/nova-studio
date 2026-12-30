# Adapted from ostris/ai-toolkit, toolkit/optimizers/automagic3.py
# Revision 92cbba637b44e4bb162b1c5b15f4ad5efe16417c (MIT)
# Copyright (c) 2024 Ostris, LLC. See the notice in automagic3.py.
"""
MIT License

Copyright (c) 2024 Ostris, LLC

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
from typing import List
import math
import torch
from .automagic3_tensors import TensorUpdates

class Automagic3(TensorUpdates, torch.optim.Optimizer):
    """Non-fused by default so accumulation, validity checks and clipping precede updates."""
    def __init__(
        self,
        params,
        lr: float = 1e-6,
        min_lr: float = 1e-8,
        max_lr: float = 1e3,
        beta2: float = 0.999,
        eps: float = 1e-30,
        clip_threshold: float = 1.0,
        weight_decay: float = 0.0,
        polarity_history: int = 8,
        fused: bool = False,
        use_stochastic_rounding: bool = True,
        lr_bump=None, decay_rate=None, bias_correction=True,
    ):
        if not (0 < beta2 < 1 and 0 < min_lr <= max_lr and eps > 0 and clip_threshold > 0):
            raise ValueError("invalid Automagic3 parameters")
        if not isinstance(polarity_history, int) or not 2 <= polarity_history <= 64:
            raise ValueError("polarity_history must be an integer from 2 to 64")
        if ((lr_bump is not None and (not math.isfinite(lr_bump) or lr_bump < 0)) or
                (decay_rate is not None and not -1 <= decay_rate < 0) or not isinstance(bias_correction, bool)):
            raise ValueError("invalid Automagic3 adaptation")
        defaults = dict(
            lr_bump=lr_bump, decay_rate=decay_rate, bias_correction=bias_correction,
            lr=lr,
            min_lr=min_lr,
            max_lr=max_lr,
            beta2=beta2,
            eps=eps,
            clip_threshold=clip_threshold,
            weight_decay=weight_decay,
            polarity_history=max(2, min(64, int(polarity_history))),
            use_stochastic_rounding=use_stochastic_rounding,
        )
        super().__init__(params, defaults)

        for group in self.param_groups:
            group.setdefault("stelaxis_base_lr", float(group["lr"]))
            if group["stelaxis_base_lr"] <= 0:
                raise ValueError("invalid nominal group rate")
        self.fused = fused
        self._rebuild_group_index()
        self._hook_handles = []
        for group in self.param_groups:
            for p in group["params"]:
                if not p.requires_grad:
                    continue
                if self.fused:
                    handle = p.register_post_accumulate_grad_hook(
                        self._make_backward_hook(group)
                    )
                    self._hook_handles.append(handle)
                elif p.dtype != torch.float32:
                    handle = p.register_post_accumulate_grad_hook(
                        self._make_accum_hook()
                    )
                    self._hook_handles.append(handle)

    @torch.no_grad()
    def step(self, closure=None):
        loss = None
        if closure is not None:
            with torch.enable_grad():
                loss = closure()
        if not self.fused:
            for group in self.param_groups:
                for p in group["params"]:
                    if not p.requires_grad:
                        continue
                    accum = getattr(p, "_accum_grad", None)
                    if accum is not None:
                        p.grad = accum
                        del p._accum_grad
                    if p.grad is None:
                        continue
                    self._update_param(p, group)
        self._apply_group_votes()
        return loss

    def _apply_group_votes(self) -> None:
        for gi, group in enumerate(self.param_groups):
            num = self._group_num[gi]
            if num is None:
                continue
            den = self._group_den[gi]
            signal = num.div_(den.clamp_(min=1e-30)).clamp_(-1.0, 1.0)
            # At full agreement a configured bump raises the nominal rate by
            # exactly lr_bump. The reverse vote applies the reciprocal factor.
            bump = group.get("lr_bump")
            if bump is not None:
                signal = signal * math.log1p(bump / group["stelaxis_base_lr"])
            factor = torch.exp(signal)
            group_lr = self._group_lr_t[gi]
            if group_lr is None:
                for p in group["params"]:
                    st = self.state.get(p)
                    if st is not None and "lr" in st:
                        group_lr = st["lr"].clone()
                        break
                if group_lr is None:
                    group_lr = torch.tensor(
                        min(max(float(group["lr"]), group["min_lr"]), group["max_lr"]),
                        dtype=torch.float32,
                        device=factor.device,
                    )
                self._group_lr_t[gi] = group_lr
            f = factor if factor.device == group_lr.device else factor.to(group_lr.device)
            group_lr.mul_(f).clamp_(min=group["min_lr"], max=group["max_lr"])
            for p in group["params"]:
                st = self.state.get(p)
                if st is None or "lr" not in st:
                    continue
                lr_t = st["lr"]
                lr_t.copy_(group_lr if group_lr.device == lr_t.device else group_lr.to(lr_t.device))
            self._group_num[gi] = None
            self._group_den[gi] = None

    def get_learning_rates(self) -> List[float]:
        out = []
        for gi, group in enumerate(self.param_groups):
            group_lr = self._group_lr_t[gi] if gi < len(self._group_lr_t) else None
            if group_lr is not None:
                out.append(float(group_lr))
                continue
            lrs = [
                self.state[p]["lr"]
                for p in group["params"]
                if p in self.state and "lr" in self.state[p]
            ]
            out.append(float(torch.stack(lrs).mean()) if lrs else float(group["lr"]))
        return out

    def get_avg_learning_rate(self) -> float:
        lrs = self.get_learning_rates()
        return sum(lrs) / len(lrs) if lrs else float(self.defaults["lr"])

    def load_state_dict(self, state_dict):
        super().load_state_dict(state_dict)
        # Optimizer.load_state_dict otherwise converts moments and rates to BF16.
        for group, saved in zip(self.param_groups, state_dict["param_groups"], strict=True):
            for p, index in zip(group["params"], saved["params"], strict=True):
                for key, value in state_dict["state"].get(index, {}).items():
                    if isinstance(value, torch.Tensor):
                        self.state[p][key] = value.to(device=p.device, copy=True)
        for group in self.param_groups:
            lrs = [
                st["lr"]
                for p in group["params"]
                if (st := self.state.get(p)) is not None
                and isinstance(st.get("lr"), torch.Tensor)
            ]
            med = None
            if lrs:
                dev = lrs[0].device
                med = torch.stack([t.to(torch.float32).to(dev) for t in lrs]).median()
            for p in group["params"]:
                st = self.state.get(p)
                if st is None:
                    continue
                if isinstance(st.get("lr"), torch.Tensor):
                    st["lr"] = st["lr"].to(torch.float32)
                    if med is not None:
                        st["lr"].copy_(med.to(st["lr"].device))
                numel = p.numel()
                H = group["polarity_history"]
                width = (numel + 7) // 8
                sh = st.get("sign_history")
                hist_ok = (
                    isinstance(sh, torch.Tensor)
                    and sh.shape == (H, width)
                    and isinstance(st.get("hist_idx"), int)
                    and 0 <= st["hist_idx"] < H
                    and isinstance(st.get("hist_fill"), int)
                    and 0 <= st["hist_fill"] <= H
                )
                if hist_ok:
                    st["sign_history"] = sh.to(torch.uint8)
                else:
                    st["sign_history"] = torch.zeros(
                        (H, width), dtype=torch.uint8, device=p.device
                    )
                    st["hist_idx"] = 0
                    st["hist_fill"] = 0
        self._rebuild_group_index()
        for gi, group in enumerate(self.param_groups):
            for p in group["params"]:
                st = self.state.get(p)
                if st is not None and isinstance(st.get("lr"), torch.Tensor):
                    self._group_lr_t[gi] = st["lr"].clamp(
                        min=group["min_lr"], max=group["max_lr"]
                    ).clone()
                    break
