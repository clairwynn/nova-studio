"""Use actual gradients and weight movement rather than scheduled step counts."""
from __future__ import annotations

import math

import torch

from ..networks import Network

SNAPSHOT_ELEMENTS = 4 * 1024 * 1024


def _sample(tensor: torch.Tensor, stride: int) -> torch.Tensor:
    if stride == 1:
        return tensor.detach()
    if tensor.is_contiguous():
        return tensor.detach().view(-1)[::stride]
    indices = torch.arange(0, tensor.numel(), stride, device=tensor.device)
    return torch.take(tensor.detach(), indices)


class Health:
    def __init__(self, state: dict | None = None):
        self.stalled_since = {} if state is None else state["stalled_since"]
        self.last_moved = 0 if state is None else state["last_moved"]
        self.validation = [] if state is None else state.get("validation", [])

    def state_dict(self) -> dict:
        return {"stalled_since": self.stalled_since, "last_moved": self.last_moved, "validation": self.validation}

    def add_validation(self, loss: float, validation: float) -> bool:
        """Flag a diverging train/validation trend only when actual evaluation is available."""
        if not math.isfinite(validation) or validation < 0:
            raise ValueError("invalid validation loss")
        self.validation = self.validation[-3:] + [(loss, validation)]
        return len(self.validation) == 4 and all(
            new_train < old_train and new_val > old_val
            for (old_train, old_val), (new_train, new_val) in zip(self.validation, self.validation[1:])
        )

    def snapshot(self, network: Network) -> dict[str, torch.Tensor]:
        # Bound diagnosis storage separately from model and optimizer memory.
        live = {k: v.tensor for k, v in network.members.items() if v.tensor.grad is not None}
        total = sum(t.numel() for t in live.values())
        self.stride = max(1, math.ceil(total / SNAPSHOT_ELEMENTS))
        # Some optimizers discard or transform gradients during step().
        # Snapshot one scalar per parameter before handing gradients to them.
        self.grad_norms = {k: _sample(t.grad, self.stride).float().norm() for k, t in live.items()}
        return {k: _sample(t, self.stride).clone() for k, t in live.items()}

    @torch.no_grad()
    def measure(self, step: int, network: Network, before: dict[str, torch.Tensor], grad_norm: float,
                threshold: float = 10.) -> dict:
        if not before:
            raise RuntimeError("no gradient reached any training parameter")
        totals = {}
        for name, old in before.items():
            param = network.members[name].tensor
            layer = name.split(".lora_")[0] if ".lora_" in name else name.rpartition(".")[0] or name
            current = _sample(param, self.stride).float()
            gradient = self.grad_norms[name]
            metrics = torch.stack((old.float().norm(), (current - old.float()).norm(), gradient))
            totals[layer] = totals.get(layer, 0) + metrics.square()
        values = torch.stack(list(totals.values())).sqrt().cpu().tolist()
        if not all(math.isfinite(v) for row in values for v in row):
            raise FloatingPointError("nonfinite training update")
        outcomes = []
        stalled = False
        moved = False
        for name in set(self.stalled_since) - totals.keys():
            self.stalled_since.pop(name)
        for key, (start, delta, grad) in zip(totals, values, strict=True):
            ratio = delta / (start + 1e-8)
            moved |= delta > 0
            if ratio < 1e-7:
                first = self.stalled_since.setdefault(key, step)
                stalled |= step - first + 1 >= 50
            else:
                self.stalled_since.pop(key, None)
            outcomes.append({"name": key[:160], "gradNorm": grad, "updateRatio": ratio})
        if moved:
            self.last_moved = step
        if not self.last_moved:
            raise RuntimeError("optimizer did not change any trained parameters")
        outcomes.sort(key=lambda row: row["updateRatio"], reverse=True)
        return {
            **({"sampled": True} if self.stride > 1 else {}),
            "status": "grad_explode" if grad_norm > threshold else ("zero_grad" if stalled else "normal"),
            "maxUpdateRatio": outcomes[0]["updateRatio"],
            "minUpdateRatio": outcomes[-1]["updateRatio"],
            "zeroGradLayers": sum(row["gradNorm"] == 0 for row in outcomes),
            "explodedLayers": sum(row["gradNorm"] > threshold for row in outcomes),
            "topLayers": outcomes[:12],
        }
