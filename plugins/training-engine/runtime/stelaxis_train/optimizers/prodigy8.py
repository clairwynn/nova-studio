"""Prodigy with per-block int8 storage between updates and shape-preserving checkpoints."""
from __future__ import annotations

import torch
from prodigyopt import Prodigy

_SLOTS = {"s", "p0", "exp_avg", "exp_avg_sq"}
_WIDTH = 256


def _pack(value):
    flat = value.detach().float().flatten()
    extra = (-flat.numel()) % _WIDTH
    rows = torch.nn.functional.pad(flat, (0, extra)).view(-1, _WIDTH)
    peak = rows.abs().amax(1, keepdim=True)
    scale = torch.where(peak > 0, peak / 127, 1.)
    code = (rows / scale).round().clamp_(-127, 127).to(torch.int8)
    return {"code": code.flatten()[:flat.numel()].contiguous().view_as(value), "scale": scale}


def _restore(entry, param):
    code, scale = entry["code"], entry["scale"]
    if code.dtype != torch.int8 or scale.dtype != torch.float32 or scale.shape != ((code.numel()+255)//256, 1):
        raise ValueError("invalid Prodigy int8 state")
    restored = code.flatten().float() * scale.repeat_interleave(_WIDTH)[:code.numel()]
    return restored.to(device=param.device, dtype=param.dtype).view_as(code)


class Prodigy8bit(Prodigy):
    def load_state_dict(self, state_dict):
        # PyTorch normally casts every tensor in an optimizer slot to the parameter dtype.
        # Keep payloads out of that conversion, including FP32 scales for tiny second moments.
        payloads = {}
        slots = {}
        for index, row in state_dict["state"].items():
            slots[index] = {key: val for key, val in row.items() if key not in _SLOTS}
            payloads[index] = {key: val for key, val in row.items() if key in _SLOTS}
        super().load_state_dict(dict(state_dict, state=slots))
        for group, loaded in zip(self.param_groups, state_dict["param_groups"], strict=True):
            for param, index in zip(group["params"], loaded["params"], strict=True):
                for key, value in payloads.get(index, {}).items():
                    self.state[param][key] = {k: v.to(param.device) for k, v in value.items()}

    @torch.no_grad()
    def step(self, closure=None):
        for param, row in self.state.items():
            for name in row.keys() & _SLOTS:
                row[name] = _restore(row[name], param)
        try:
            return super().step(closure)
        finally:
            for row in self.state.values():
                for name in row.keys() & _SLOTS:
                    row[name] = _pack(row[name])
