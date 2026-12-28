"""Orthogonal linear adapters with block Cayley and butterfly factorizations."""
from __future__ import annotations

import math

import torch
from torch import nn

from .structured import LinearAdapter


class Orthogonal(LinearAdapter):
    """Apply orthogonal rotations on output channels, leaving the bias untouched."""

    def __init__(self, base, *, butterfly=False, **opts):
        super().__init__(base, **opts)
        width = base.out_features
        options = opts["cfg"].get("extraArgs", {})
        block = options.get("blockSize")
        if block is None:
            limit = min(max(2, opts["rank"]), min(width, 128))
            choices = [v for v in range(2, min(256, width) + 1) if not width % v]
            if butterfly:
                choices = [v for v in choices if not v % 2 and width > v and not (width // v) & (width // v - 1)]
            block = min(choices, key=lambda v: abs(v - limit), default=None)
        if type(block) is not int or block < 2 or block > 256 or width % block:
            raise ValueError("OFT blockSize must be an exact divisor between 2 and 256")
        self.block = block
        self.groups = width // block
        if butterfly and (block % 2 or self.groups < 2 or self.groups & (self.groups - 1)):
            raise ValueError("BOFT requires even blockSize and a power-of-two number of blocks")
        stages = 1 + int(math.log2(self.groups)) if butterfly else 1
        matrices = torch.zeros(stages, self.groups, block, block, device=base.weight.device, dtype=torch.float32)
        self.oft_blocks = nn.Parameter(matrices)
        for stage in range(1, stages):
            # Move one group bit into each block, mixing pairs of half-blocks.
            shift = 1 << (stage - 1)
            columns = torch.arange(width, device=base.weight.device)
            blocks, offset = columns // block, columns % block
            exchange = ((blocks & shift) != 0) ^ (offset >= block // 2)
            permutation = torch.where(exchange, (blocks ^ shift) * block + (offset + block // 2) % block, columns)
            self.register_buffer(f"mix_{stage}", permutation, persistent=False)

    def _matrices(self, stage: int, drop: bool) -> torch.Tensor:
        raw = self.oft_blocks[stage].float()
        if drop and self.training and self.rank_dropout:
            keep = torch.rand((*raw.shape[:2], 1), device=raw.device) >= self.rank_dropout
            raw = raw * keep / (1 - self.rank_dropout)
        skew = (raw - raw.transpose(-1, -2)) * self.scale
        identity = torch.eye(self.block, dtype=torch.float32, device=raw.device)
        return torch.linalg.solve(identity - skew, identity + skew)

    def _rotate(self, x: torch.Tensor, training: bool = False) -> torch.Tensor:
        with torch.autocast(x.device.type, enabled=False):
            stages = range(len(self.oft_blocks))
            shape = x.shape
            current = x.float().reshape(-1, shape[-1])
            for stage in stages:
                if stage:
                    order = getattr(self, f"mix_{stage}")
                    current = current.index_select(-1, order)
                # Each stage permutes half-blocks, rotates, then undoes that permutation.
                rotation = self._matrices(stage, training)
                layers = current.reshape(-1, self.groups, self.block)
                current = torch.einsum("bgi,gij->bgj", layers, rotation).flatten(-2)
                if stage:
                    current = current.index_select(-1, order)
            return current.reshape(shape)

    def residual(self, x, output):
        core = output.float() if self.bias is None else output.float() - self.bias.float()
        return self._rotate(core, self.training) - core

    def merged_weight(self):
        return self._rotate(self.weight.T).T
