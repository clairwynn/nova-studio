"""Shared state for optimizer updates, including precise restart."""
from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path

import torch

from . import checkpoints, parallel
from .checkpoints import random_state
from .checkpoints.retention import Retention
from .control import Inbox, apply_patch
from .health import Health
from .networks import inject
from .optimizers import build_optimizer
from .schedulers import Schedule
from .telemetry import Telemetry


class Session:
    def __init__(self, cfg, model, targets, batches, run: Path, fingerprint, device, stream,
                 optimizer_classes, can_prune, *, smoke=False):
        self.cfg = cfg
        self.run = run
        self.output = None if smoke else checkpoints.directory(run / "output")
        self.batches = batches
        self.device = device
        self.count = getattr(batches, "batches_per_epoch", None)
        self.telemetry = Telemetry(stream if not parallel.rank() else parallel.Sink())
        self.model = model
        self.network = inject(model, targets, cfg["network"])
        if cfg["network"]["type"] != "full":
            precision = cfg.get("runtime", {}).get("loraPrecision", "fp32")
            dtype = {"fp32": torch.float32, "bf16": torch.bfloat16, "fp16": torch.float16}[precision]
            for member in self.network.members.values():
                member.tensor.data = member.tensor.data.to(dtype=dtype)
        self.fingerprint = fingerprint
        self.binding = checkpoints.binding(cfg, self.network, fingerprint)
        self.retention = None if smoke else Retention(
            self.output, self.binding, cfg["saving"]["maxSavesToKeep"], can_prune)
        self.precision = {"bf16": torch.bfloat16, "fp32": torch.float32,
                          "fp16": torch.float16}[cfg["runtime"]["mixedPrecision"]]
        if self.precision == torch.float16 and device.type != "cuda":
            raise ValueError("FP16 training requires CUDA loss scaling")
        self.scaler = torch.amp.GradScaler("cuda") if self.precision == torch.float16 else None
        if cfg.get("initWeightsPath"):
            checkpoints.load_initial(Path(cfg["initWeightsPath"]), self.network)
        self.group = parallel.Group(cfg, model, device, self.binding)
        self.optimizer = build_optimizer(self.network, cfg["optimizer"], optimizer_classes)
        self.group.attach(model, self.optimizer, cfg)
        if cfg["runtime"].get("torchCompile"):
            target = self.group.module if self.group.module is not None else getattr(model, "transformer", model)
            target.compile(dynamic=True, backend="inductor" if device.type == "cuda" else "aot_eager")
        self.scheduler = Schedule(self.optimizer, cfg)
        self.ema = None
        if cfg["saving"]["ema"]["enabled"]:
            with self.group.full():
                self.ema = {k: v.float().clone() for k, v in self.network.state().items()}
        self.health = Health()
        self.step = self.micro = 0
        self.patch = {}
        self.saved = None
        self.model.train()
        for module in self.model.modules():
            if isinstance(module, torch.nn.modules.batchnorm._BatchNorm) and not any(
                p.requires_grad for p in module.parameters()
            ):
                module.eval()
        if not cfg.get("resumeStatePath"):
            parallel.seed_worker(device)
        seen = self._resume(Path(cfg["resumeStatePath"])) if cfg.get("resumeStatePath") else []
        self.start_step = self.step
        self.inbox = None
        if not smoke:
            self.inbox = (Inbox(run / "control", self.telemetry, seen) if self.group.primary
                          else parallel.PassiveInbox(run / "control", seen))

    def _buffers(self) -> dict:
        return {name: tensor for name, tensor in self.model.named_buffers() if name.rpartition(".")[2] in (
            "num_batches_tracked", "running_mean", "running_var")}

    def _snapshot(self, optimizer_state) -> dict:
        return {
            "binding": self.binding,
            "epochLimit": self.cfg.get("epochs"),
            "step": self.step,
            "micro": self.micro,
            "network": self.network.state(),
            "buffers": self._buffers(),
            "optimizer": optimizer_state,
            "scheduler": self.scheduler.state_dict(),
            "ema": self.ema,
            "scaler": self.scaler.state_dict() if self.scaler is not None else None,
            "health": self.health.state_dict(),
            "batchCount": self.count,
            "batchState": parallel.distributed_state(self.batches.state_dict()),
            "patch": self.patch,
            "processed": sorted(self.inbox.seen),
            "random": parallel.distributed_state(random_state.capture(self.device)),
        }

    @torch.no_grad()
    def _resume(self, path: Path) -> list[str]:
        def prior_binding(saved):
            # Extending an explicitly completed run may only increase its horizon.
            # Interrupted or paused jobs must retain their exact original schedule.
            completed = saved.get("step")
            if type(completed) is not int or completed <= 0:
                return None
            previous = dict(self.cfg, steps=completed)
            if self.cfg.get("horizonMode") == "epochs":
                epochs = saved.get("epochLimit")
                if type(epochs) is not int or not 0 < epochs < self.cfg["epochs"] or not self.count:
                    return None
                accumulation = self.cfg["gradAccum"]
                # Bind to the original nominal schedule. Extending a completed
                # partial group can require more updates than a single long run.
                previous["steps"] = (epochs * self.count + accumulation - 1) // accumulation
                if saved.get("micro") != epochs * self.count or completed < previous["steps"]:
                    return None
                previous["epochs"] = epochs
            elif completed >= self.cfg["steps"]:
                return None
            return checkpoints.binding(previous, self.network, self.fingerprint)

        saved = checkpoints.read_state(path, self.binding, extend_completed=prior_binding)
        step, micro = saved["step"], saved["micro"]
        if type(step) is not int or step <= 0 or saved["scheduler"]["cursor"] != step:
            raise ValueError("checkpoint already finished or contains an invalid step")
        if saved["batchCount"] != self.count or type(micro) is not int or micro < step:
            raise ValueError("inconsistent checkpoint batch cursor")
        if self.cfg.get("horizonMode") == "epochs":
            accumulation = self.cfg["gradAccum"]
            remaining = self.cfg["epochs"] * self.count - micro
            if remaining <= 0:
                raise ValueError("checkpoint already finished or contains an invalid step")
            # At most one short accumulation per completed epoch boundary.
            whole, partial = divmod(micro, self.count)
            maximum = whole * ((self.count + accumulation - 1) // accumulation) + partial // accumulation
            if micro > step * accumulation or step > maximum:
                raise ValueError("inconsistent checkpoint accumulation")
            total = step + (remaining + accumulation - 1) // accumulation
            if total != self.cfg["steps"]:
                self.cfg["steps"] = total
                self.scheduler = Schedule(self.optimizer, self.cfg)
        elif step >= self.cfg["steps"]:
            raise ValueError("checkpoint already finished or contains an invalid step")
        with self.group.full(write=True):
            self.network.restore(saved["network"])
        buffers = self._buffers()
        if saved["buffers"].keys() != buffers.keys():
            raise ValueError("model buffers do not match")
        for name, tensor in buffers.items():
            tensor.copy_(saved["buffers"][name])
        self.group.restore_optimizer(self.optimizer, saved["optimizer"])
        if saved["patch"]:
            self.update(saved["patch"])
        self.scheduler.load_state_dict(saved["scheduler"], self.cfg)
        if (saved["ema"] is None) != (self.ema is None):
            raise ValueError("checkpoint EMA differs from configuration")
        if self.ema is not None:
            if self.ema.keys() != saved["ema"].keys():
                raise ValueError("checkpoint EMA keys differ")
            for key in self.ema:
                if saved["ema"][key].shape != self.ema[key].shape:
                    raise ValueError("checkpoint EMA shape mismatch")
                self.ema[key].copy_(saved["ema"][key])
        if self.scaler is not None:
            self.scaler.load_state_dict(saved["scaler"])
        self.batches.load_state_dict(parallel.local_state(saved["batchState"]))
        self.health = Health(saved["health"])
        self.step, self.micro = step, micro
        self.telemetry.emit(step=step, totalSteps=self.cfg["steps"], resumed=True)
        random_state.restore(parallel.local_state(saved["random"]), self.device)
        return saved["processed"]

    def update(self, patch: dict) -> None:
        apply_patch(self.cfg, patch, self.scheduler)
        self.patch.update(patch)

    @torch.no_grad()
    def update_ema(self) -> None:
        if self.ema is not None:
            decay = self.cfg["saving"]["ema"]["decay"]
            for name, value in self.network.state().items():
                self.ema[name].lerp_(value.float(), 1 - decay)

    @contextmanager
    def _evaluation_weights(self, state=None):
        if not callable(getattr(self.optimizer, "eval", None)):
            yield
            return
        training = {k: v.clone() for k, v in self.network.state().items()}
        if state is not None:
            state["network"] = training
        try:
            self.optimizer.eval()
            yield
        finally:
            self.optimizer.train()
            # Do not accumulate round-off from repeated eval/train interpolation.
            self.network.restore(training)

    @contextmanager
    def preview(self, seed: int | None):
        old_modes = [(layer, layer.training) for layer in self.model.modules()]
        backup = None
        with random_state.isolated(self.device, seed), torch.no_grad(), self._evaluation_weights():
            try:
                self.model.eval()
                if self.cfg["sampling"]["useEma"]:
                    backup = {k: v.clone() for k, v in self.network.state().items()}
                    self.network.restore(self.ema)
                yield
            finally:
                if backup is not None:
                    self.network.restore(backup)
                for layer, mode in old_modes:
                    layer.training = mode

    def commit(self, reason: str, *, require_state: bool) -> None:
        if self.output is None or self.inbox is None:
            raise RuntimeError("smoke sessions cannot commit outputs")
        if self.health.last_moved <= self.start_step:
            raise RuntimeError("no verified parameter update")
        optim = self.group.optimizer_state(self.optimizer) if require_state else None
        with self.group.full():
            state = self._snapshot(optim) if require_state else None
            with self._evaluation_weights(state):
                if self.group.primary:
                    self.saved = checkpoints.publish(self.output, self.cfg, self.step, self.network,
                                                     state, reason=reason, ema=self.ema)
        self.saved = parallel.primary(self.saved)
        if self.group.primary:
            self.retention.observe(self.saved, reason)
        self.telemetry.emit(step=self.step, totalSteps=self.cfg["steps"], saveReason=reason,
                            deferred_retention=self.retention.deferred, **self.saved.event())
