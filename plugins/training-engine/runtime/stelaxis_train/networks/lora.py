"""Low-rank residual branches for Linear and ordinary Conv2d projections."""
from __future__ import annotations

import math

import torch
from torch import nn
from torch.nn import functional as F


class LoRA(nn.Module):
    def __init__(self, base: nn.Linear | nn.Conv2d, *, rank: int, alpha: float, strength: float, cfg: dict):
        super().__init__()
        if isinstance(base, nn.Conv2d) and base.groups != 1:
            raise ValueError("grouped convolutions require specialized adapters")
        self.base = base.requires_grad_(False)
        self.alpha, self.scale = alpha, strength * alpha / rank
        self.network_dropout = cfg["networkDropout"]
        self.rank_dropout = cfg["rankDropout"]
        self.module_dropout = cfg["moduleDropout"]
        kwargs = {"device": base.weight.device, "dtype": torch.float32}
        if isinstance(base, nn.Linear):
            self.lora_A = nn.Linear(base.in_features, rank, bias=False, **kwargs)
            self.lora_B = nn.Linear(rank, base.out_features, bias=False, **kwargs)
        else:
            self.lora_A = nn.Conv2d(base.in_channels, rank, base.kernel_size, stride=base.stride,
                                    padding=base.padding, dilation=base.dilation, padding_mode=base.padding_mode,
                                    bias=False, **kwargs)
            self.lora_B = nn.Conv2d(rank, base.out_channels, 1, bias=False, **kwargs)
        nn.init.kaiming_uniform_(self.lora_A.weight, a=math.sqrt(5))
        nn.init.zeros_(self.lora_B.weight)

    @property
    def weight(self):
        return self.base.weight

    @property
    def bias(self):
        return self.base.bias

    @staticmethod
    def _project(layer: nn.Linear | nn.Conv2d, x: torch.Tensor) -> torch.Tensor:
        if isinstance(layer, nn.Linear):
            return F.linear(x, layer.weight.float())
        return layer._conv_forward(x, layer.weight.float(), None)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        result = self.base(x)
        hidden = self._project(self.lora_A, x.float())
        hidden = F.dropout(hidden, p=self.network_dropout, training=self.training)
        if self.training and self.rank_dropout:
            axes = [1] * hidden.ndim
            rank_axis = -1 if isinstance(self.base, nn.Linear) else -3
            axes[rank_axis] = hidden.shape[rank_axis]
            mask = torch.rand(axes, device=hidden.device) >= self.rank_dropout
            hidden = hidden * mask / (1 - self.rank_dropout)
        update = self._project(self.lora_B, hidden) * self.scale
        if self.training and self.module_dropout:
            update = update * (torch.rand((), device=hidden.device) >= self.module_dropout)
        return result + update.to(result.dtype)

    @torch.no_grad()
    def merge_to(self) -> nn.Module:
        output = self.lora_B.weight.float().flatten(1)
        hidden = self.lora_A.weight.float().flatten(1)
        delta = (output @ hidden).reshape(self.base.weight.shape)
        merged = (self.base.weight.float() + delta * self.scale).to(self.base.weight)
        if not bool(torch.isfinite(merged).all()):
            raise FloatingPointError("adapter merge overflow")
        self.base.weight.copy_(merged)
        return self.base
