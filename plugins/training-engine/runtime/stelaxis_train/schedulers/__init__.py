"""Step-indexed learning rate schedules. A cursor counts completed optimizer updates."""
from __future__ import annotations

import math

from ..optimizers import group_lr
from ..training_options import number, positive_int, probability

KINDS = {"constant", "constant_with_warmup", "cosine_with_warmup", "linear", "cosine", "cosine_with_restarts", "polynomial",
         "inverse_sqrt", "rex", "piecewise"}


class Schedule:
    def __init__(self, optimizer, cfg: dict):
        self.optimizer = optimizer
        self.total = cfg["steps"]
        self.cursor = 0
        spec = cfg["scheduler"]
        self.kind = spec["type"]
        if self.kind not in KINDS:
            raise ValueError("unsupported scheduler")
        ratio = spec["warmupRatio"]
        warmup = (math.ceil(self.total * probability(ratio, "warmupRatio")) if ratio is not None
                  else positive_int(spec["warmupSteps"], "warmupSteps", 0))
        self.warmup = warmup
        if self.warmup > self.total:
            raise ValueError("warmup exceeds horizon")
        self._configure_warmup()
        self.cycles = number(spec["numCycles"], "numCycles")
        self.floor = probability(spec["minLrRatio"], "minLrRatio")
        self.power = number(spec["power"], "power")
        arguments = spec.get("args", {})
        allowed = {"rex": {"d"}, "piecewise": {"mode"}}.get(self.kind, set())
        if not isinstance(arguments, dict) or set(arguments) - allowed:
            raise ValueError("unexpected scheduler arguments")
        self.curvature = probability(arguments.get("d", 0.5), "rex.d")
        self.interpolation = arguments.get("mode", "linear")
        if not self.curvature or self.interpolation not in ("linear", "step"):
            raise ValueError("invalid scheduler arguments")
        self.points = []
        for point in spec["piecewisePoints"]:
            index = positive_int(point["step"], "piecewise step", 0)
            value = number(point["lrMultiplier"], "piecewise multiplier", zero=True)
            if index > self.total or self.points and index <= self.points[-1][0]:
                raise ValueError("scheduler points must be strictly ordered within the horizon")
            self.points.append((index, value))
        if self.kind == "piecewise" and not self.points:
            raise ValueError("piecewise scheduler needs at least one point")
        self.rebaseline_lrs(cfg["optimizer"])

    def _configure_warmup(self):
        configure = getattr(self.optimizer, "configure_external_warmup", None)
        if callable(configure):
            configure(self.warmup)

    def multiplier(self) -> float:
        if self.cursor < self.warmup:
            return (self.cursor + 1) / self.warmup
        span = max(1, self.total - self.warmup)
        progress = min(1.0, max(0.0, (self.cursor - self.warmup) / span))
        if self.kind.startswith("constant"):
            value = 1.0
        elif self.kind == "linear":
            value = 1.0 - progress
        elif self.kind in ("cosine", "cosine_with_warmup", "cosine_with_restarts"):
            if self.kind.endswith("restarts") and progress < 1:
                progress = (progress * self.cycles) % 1
            value = 0.5 + 0.5 * math.cos(math.pi * progress)
        elif self.kind == "polynomial":
            value = (1.0 - progress) ** self.power
        elif self.kind == "inverse_sqrt":
            value = math.sqrt(max(1, self.warmup) / max(1, self.cursor + 1))
        elif self.kind == "rex":
            value = (1.0 - progress) / (self.curvature + (1 - self.curvature) * (1 - progress))
        else:
            value = self._interpolate()
        return self.floor + (1.0 - self.floor) * value

    def _interpolate(self) -> float:
        x, y = 0, 1.0
        for until, target in self.points:
            if self.cursor < until:
                if self.interpolation == "step":
                    return y
                return y + (target - y) * ((self.cursor - x) / (until - x))
            x, y = until, target
        return y

    def _apply(self) -> None:
        factor = self.multiplier()
        for group, base in zip(self.optimizer.param_groups, self.base_lrs, strict=True):
            group["initial_lr"] = base
            group["lr"] = number(base * factor, "scheduled lr", zero=True)

    def rebaseline_lrs(self, options: dict) -> None:
        self.base_lrs = [group_lr(group, options) for group in self.optimizer.param_groups]
        self._apply()

    def step(self) -> None:
        self.cursor += 1
        self._apply()

    def lr_map(self) -> dict[str, float]:
        by_group: dict[str, float] = {}
        for i, group in enumerate(self.optimizer.param_groups):
            component = group["component"]
            key = component if component not in by_group else f"{component}.{group['role']}.{i}"
            by_group[key] = group["lr"] * group.get("d", 1.0)
        return by_group

    def state_dict(self) -> dict:
        return {"cursor": self.cursor, "base_lrs": list(self.base_lrs)}

    def load_state_dict(self, state: dict, cfg: dict) -> None:
        self._configure_warmup()
        self.cursor = positive_int(state["cursor"], "cursor", 0)
        self.rebaseline_lrs(cfg["optimizer"])
        if self.cursor >= self.total or self.base_lrs != state["base_lrs"]:
            raise ValueError("checkpoint schedule diverges from configuration")
