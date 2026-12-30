"""Structured linear adapters. All merge paths operate on float32 weight deltas."""
from __future__ import annotations

import math

import torch
from torch import nn
from torch.nn import functional as F


def _factor(size: int, requested: int) -> int:
    if type(requested) is not int or requested == 0 or requested < -1:
        raise ValueError("invalid Kronecker factor")
    if requested != -1:
        if size % requested:
            raise ValueError("Kronecker factor must divide both linear dimensions")
        return requested
    return next(d for d in range(math.isqrt(size), 0, -1) if not size % d)


class LinearAdapter(nn.Module):
    def __init__(self, base: nn.Linear, *, rank: int, alpha: float, strength: float, cfg: dict):
        super().__init__()
        self.base = base.requires_grad_(False)
        self.alpha, self.scale = alpha, strength * alpha / rank
        self.network_dropout = cfg["networkDropout"]
        self.rank_dropout = cfg["rankDropout"]
        self.module_dropout = cfg["moduleDropout"]

    @property
    def weight(self):
        return self.base.weight

    @property
    def bias(self):
        return self.base.bias

    def factor(self, rows: int, columns: int, zero: bool = False) -> nn.Parameter:
        parameter = nn.Parameter(torch.empty(rows, columns, dtype=torch.float32, device=self.weight.device))
        if zero:
            return nn.init.zeros_(parameter)
        return nn.init.kaiming_uniform_(parameter, a=math.sqrt(5))

    def dropout(self, matrix: torch.Tensor) -> torch.Tensor:
        if not self.training or not self.rank_dropout:
            return matrix
        mask = torch.rand((matrix.shape[0], 1), device=matrix.device) >= self.rank_dropout
        return matrix * mask / (1 - self.rank_dropout)

    def residual(self, x: torch.Tensor, output: torch.Tensor) -> torch.Tensor:
        raise NotImplementedError

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        base = self.base(x)
        update = self.residual(x.float(), base)
        if self.training and self.module_dropout:
            update = update * (torch.rand((), device=x.device) >= self.module_dropout)
        return base + F.dropout(update, self.network_dropout, self.training).to(base.dtype)

    def merged_weight(self) -> torch.Tensor:
        raise NotImplementedError

    @torch.no_grad()
    def merge_to(self) -> nn.Module:
        updated = self.merged_weight().to(self.weight)
        if not bool(torch.isfinite(updated).all()):
            raise FloatingPointError("adapter merge overflow")
        self.weight.copy_(updated)
        return self.base


class LoKr(LinearAdapter):
    """Kronecker product with a small full factor and a low-rank second factor."""

    def __init__(self, base, **opts):
        super().__init__(base, **opts)
        requested = opts["cfg"].get("factor", -1)
        rank = opts["rank"]
        out1 = _factor(base.out_features, requested)
        in1 = _factor(base.in_features, requested)
        self.lokr_w1 = self.factor(out1, in1)
        self.lokr_w2_a = self.factor(base.out_features // out1, rank, zero=True)
        self.lokr_w2_b = self.factor(rank, base.in_features // in1)

    def residual(self, x, output):
        blocks = x.unflatten(-1, (self.lokr_w1.shape[1], self.lokr_w2_b.shape[1]))
        b = F.linear(F.linear(blocks, self.dropout(self.lokr_w2_b.float())), self.lokr_w2_a.float())
        return F.linear(b.transpose(-1, -2), self.lokr_w1.float()).transpose(-1, -2).flatten(-2) * self.scale

    def merged_weight(self):
        return self.weight.float() + self.scale * torch.kron(
            self.lokr_w1.float(), self.lokr_w2_a.float() @ self.lokr_w2_b.float()
        )


class LoHa(LinearAdapter):
    """Hadamard product of two low-rank matrices."""

    def __init__(self, base, **opts):
        super().__init__(base, **opts)
        rank = opts["rank"]
        self.hada_w1_a = self.factor(base.out_features, rank, zero=True)
        self.hada_w1_b = self.factor(rank, base.in_features)
        self.hada_w2_a = self.factor(base.out_features, rank)
        self.hada_w2_b = self.factor(rank, base.in_features)

    def residual(self, x, output):
        b1, b2 = self.dropout(self.hada_w1_b.float()), self.dropout(self.hada_w2_b.float())
        a1, a2 = self.hada_w1_a.float(), self.hada_w2_a.float()
        if b1.shape[0] ** 2 < min(self.weight.shape):
            # Expand only the rank axes when this is cheaper than dense weights.
            down = (b1[:, None, :] * b2[None, :, :]).flatten(0, 1)
            up = (a1[:, :, None] * a2[:, None, :]).flatten(1)
            return F.linear(F.linear(x, down), up) * self.scale
        return F.linear(x, (a1 @ b1) * (a2 @ b2)) * self.scale

    def merged_weight(self):
        update = (self.hada_w1_a.float() @ self.hada_w1_b.float()) * (self.hada_w2_a.float() @ self.hada_w2_b.float())
        return self.weight.float() + update * self.scale


class DoRA(LinearAdapter):
    """Separate per-row magnitude from the direction of a low-rank residual."""

    def __init__(self, base, **opts):
        super().__init__(base, **opts)
        self.lora_A = nn.Linear(base.in_features, opts["rank"], bias=False,
                                device=base.weight.device, dtype=torch.float32)
        self.lora_B = nn.Linear(opts["rank"], base.out_features, bias=False,
                                device=base.weight.device, dtype=torch.float32)
        nn.init.zeros_(self.lora_B.weight)
        self.dora_scale = nn.Parameter(self.weight.detach().float().norm(dim=1))

    def residual(self, x, output):
        a, b = self.dropout(self.lora_A.weight.float()), self.lora_B.weight.float()
        with torch.no_grad(), torch.autocast(self.weight.device.type, enabled=False):
            # Row norm of W + sBA without materializing the full BA matrix.
            base = self.weight.float()
            cross = ((base @ a.T) * b).sum(dim=1)
            square = ((b @ (a @ a.T)) * b).sum(dim=1)
            norm = (base.square().sum(dim=1) + 2 * self.scale * cross + self.scale**2 * square).clamp_min(1e-16).sqrt()
        factor = self.dora_scale.float() / norm
        core = output.float() if self.bias is None else output.float() - self.bias.float()
        return core * (factor - 1) + F.linear(F.linear(x, a), b) * (factor * self.scale)

    def merged_weight(self):
        new = self.weight.float() + (self.lora_B.weight.float() @ self.lora_A.weight.float()) * self.scale
        return F.normalize(new, dim=1, eps=1e-8) * self.dora_scale.float().unsqueeze(1)
