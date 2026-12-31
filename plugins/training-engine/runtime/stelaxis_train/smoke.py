"""Single optimizer update for preflight. The training output and control trees are never opened."""
from __future__ import annotations

import io
import secrets
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import is_dataclass, fields
from pathlib import Path
from typing import Callable, Mapping, TextIO

import torch
from torch import nn

from .checkpoints import random_state
from .networks import Targets
from .training_options import prepare
from .training_session import Session


@contextmanager
def _restore_inputs(model: nn.Module, targets: Targets, batches, full: bool):
    """Undo injection, modes, trainable flags and source cursor, including on failure."""
    flags = [(layer, layer.training) for layer in model.modules()]
    originals = [] if full else [(model.get_submodule(name.rpartition(".")[0]), name.rpartition(".")[2],
                                  model.get_submodule(name)) for name in targets]
    parameters = [(param, param.requires_grad, param.grad) for param in model.parameters()]
    weights = [(p, p.detach().to("cpu", copy=True)) for p, _, _ in parameters] if full else []
    buffers = [(buf, buf.detach().clone()) for buf in model.buffers()]
    cursor = deepcopy(batches.state_dict())
    try:
        yield
    finally:
        with torch.no_grad():
            for owner, name, original in originals:
                setattr(owner, name, original)
            for layer, flag in flags:
                layer.training = flag
            for param, requires_grad, grad in parameters:
                param.requires_grad_(requires_grad)
                param.grad = grad
            for tensor, value in (*weights, *buffers):
                tensor.copy_(value)
        batches.load_state_dict(cursor)


def _outputs(value, depth=0):
    if depth > 6:
        return
    if isinstance(value, torch.Tensor):
        yield value
    elif isinstance(value, (tuple, list, dict)):
        for item in (value.values() if isinstance(value, dict) else value):
            yield from _outputs(item, depth + 1)
    elif is_dataclass(value):
        for field in fields(value):
            yield from _outputs(getattr(value, field.name), depth + 1)


class _Witness:
    """Count actual module invocation and gradients, once per microbatch."""

    def __init__(self, job):
        self.job = job
        self.forward: set[int] = set()
        self.backward: set[int] = set()
        self.updates = 0
        self._remaining: set[int] | None = None
        self._chunk: tuple[int, ...] | None = None
        self.hooks = []

    def _forward(self, _layer, _args, output):
        index = self.job.micro
        self.forward.add(index)
        for tensor in _outputs(output):
            if tensor.requires_grad:
                tensor.register_hook(lambda _grad, i=index: self.backward.add(i))

    def prepare_step(self):
        """Freeze the participating parameters after backward, before groups are paged."""
        job = self.job
        if self.updates or self._remaining is not None:
            raise RuntimeError("unexpected optimizer step before smoke update")
        if job.device.type != "cuda" or not job.cfg["runtime"].get("cpuOffload"):
            return
        active = [m.tensor for m in job.network.members.values() if m.tensor.grad is not None]
        expected = {id(p) for p in active}
        registered = [id(p) for group in job.optimizer.param_groups for p in group["params"]
                      if p.grad is not None]
        # A zero-valued LoRA gradient still participates. An absent gradient does not.
        if (not expected or len(expected) != len(active) or any(not p.grad.numel() for p in active)
                or len(registered) != len(expected) or set(registered) != expected):
            raise RuntimeError("invalid offloaded optimizer parameter coverage")
        self._remaining = expected
        self.hooks.append(job.optimizer.register_step_pre_hook(self._before_chunk))

    def _before_chunk(self, optimizer, _args, _kwargs):
        if self._remaining is None or self._chunk is not None or len(optimizer.param_groups) != 1:
            raise RuntimeError("invalid offloaded optimizer chunk")
        params = optimizer.param_groups[0]["params"]
        ids = tuple(id(p) for p in params)
        if (not ids or len(set(ids)) != len(ids) or not self._remaining.issuperset(ids)
                or any(p.grad is None or not p.grad.numel() for p in params)):
            raise RuntimeError("invalid or repeated offloaded optimizer chunk")
        self._chunk = ids

    def _updated(self, optimizer, _args, _kwargs):
        if self._remaining is None:
            self.updates += 1
            return
        # Optimizers such as Automagic2 clear gradients during step. Match identities here.
        if (self._chunk is None or len(optimizer.param_groups) != 1
                or tuple(id(p) for p in optimizer.param_groups[0]["params"]) != self._chunk):
            raise RuntimeError("unmatched offloaded optimizer chunk")
        self._remaining.difference_update(self._chunk)
        self._chunk = None
        if not self._remaining:
            self.updates += 1

    def __enter__(self):
        observed = {self.job.model, *self.job.network.adapters.values()}
        if not self.job.network.adapters:
            observed.update(layer for layer in self.job.model.modules()
                            if any(p.requires_grad for p in layer.parameters(recurse=False)))
        self.hooks.append(self.job.optimizer.register_step_post_hook(self._updated))
        self.hooks.extend(layer.register_forward_hook(self._forward) for layer in observed)
        return self

    def __exit__(self, exc_type, *_):
        for hook in self.hooks:
            hook.remove()
        if exc_type is None and self._remaining is not None and (
                self._remaining or self._chunk is not None or self.updates != 1):
            raise RuntimeError("incomplete offloaded optimizer update")


def smoke_one_step(cfg: dict, *, model: nn.Module, target_modules: Targets, batches, compute_loss: Callable,
                   run_dir: Path | str, fingerprint: str, sample: Callable | None = None,
                   stream: TextIO | None = None, stop_requested: Callable[[], bool] | None = None,
                   optimizer_classes: Mapping[str, type[torch.optim.Optimizer]] | None = None,
                   validate_model: Callable | None = None, can_prune: Callable | None = None) -> dict:
    """Use the production optimizer path once, including gradient accumulation.

    No control, preview, hooks, output callbacks or publishing. Pack and dataset
    loaders must also disable their own persistence when constructing test inputs.
    Counts are actual microbatch forwards/backwards and actual optimizer updates.
    """
    from .trainer import _loss, _step

    isolated_cfg = deepcopy(cfg)
    isolated_cfg["saving"] = {**isolated_cfg.get("saving", {}), "postExportCommand": ""}
    isolated_cfg["hooks"] = []
    isolated_cfg["caching"] = {**isolated_cfg.get("caching", {}), "cacheLatentsToDisk": False,
                               "cacheTextEmbeddingsToDisk": False}
    options = prepare(isolated_cfg, batches)
    device = next(model.parameters()).device
    if device.type not in ("cpu", "cuda"):
        raise ValueError("unsupported training device")
    if stop_requested is not None and stop_requested():
        raise InterruptedError("smoke cancelled before starting")
    seed = options.get("seed")
    if seed is None:
        from .parallel import primary
        seed = primary(secrets.randbits(31))
    with random_state.isolated(device, seed, options.get("deterministic")):
        with _restore_inputs(model, target_modules, batches, options["network"]["type"] == "full"):
            job = Session(options, model, target_modules, batches, Path(run_dir), fingerprint, device,
                          io.StringIO(), optimizer_classes, None, smoke=True)
            if not job.network.assign_step(job.step):
                raise RuntimeError("all parameters are frozen")
            start, first_micro = job.step, job.micro
            with _Witness(job) as witness:
                loss = _loss(job, compute_loss)
                expected = set(range(first_micro + 1, job.micro + 1))
                if loss is None or not expected or witness.forward != expected or witness.backward != expected:
                    raise RuntimeError("no verified forward and backward for every microbatch")
                witness.prepare_step()
                metrics = _step(job, observe=True)
            if (not metrics or witness.updates != 1 or job.step != start + 1
                    or job.health.last_moved != job.step or metrics[0] <= 0):
                raise RuntimeError("smoke did not perform one verified optimizer update")
            return {"forwardSteps": len(witness.forward), "backwardSteps": len(witness.backward),
                    "startMicro": first_micro, "endMicro": job.micro, "batchesPerEpoch": job.count,
                    "optimizerSteps": witness.updates, "startStep": start, "endStep": job.step,
                    "loss": loss, "gradNorm": metrics[0], "maxUpdateRatio": metrics[1]["maxUpdateRatio"]}
