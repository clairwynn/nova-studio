"""Real optimizer steps shared by model packs. Test networks live outside the runtime."""
from __future__ import annotations

import math
import secrets
import time
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Mapping, TextIO

import torch
from torch import nn

from .checkpoints import Saved, directory, random_state
from .networks import Targets
from .smoke import smoke_one_step
from .telemetry import Telemetry, wire_path
from .training_options import prepare
from .training_session import Session
from .preview import render_preview
from .memory import step_offloaded, attention, device_metrics
from . import parallel

__all__ = ["TrainResult", "train", "smoke_one_step"]


@dataclass(frozen=True)
class TrainResult:
    status: str
    exit_code: int
    step: int
    weights_path: Path
    state_path: Path | None
    deferred_retention: int = 0


def _accumulation(job: Session) -> int:
    count = job.cfg["gradAccum"]
    if job.cfg.get("horizonMode") == "epochs":
        remaining = job.cfg.get("epochs", 10) * job.count - job.micro
        if remaining <= 0:
            raise RuntimeError("epoch horizon reached before all optimizer updates")
        count = min(count, remaining)
    return count


def _loss(job: Session, compute_loss: Callable) -> float | None:
    job.optimizer.zero_grad(set_to_none=True)
    parts = _accumulation(job)
    total = 0.0
    for _ in range(parts):
        try:
            batch = next(job.batches)
        except StopIteration as exc:
            raise RuntimeError("batch source exhausted before requested updates") from exc
        job.micro += 1
        runtime = job.cfg["runtime"]
        with attention(runtime), torch.autocast(job.device.type, dtype=job.precision, enabled=job.precision != torch.float32):
            value = job.group.loss(compute_loss, job, batch)
        if not isinstance(value, torch.Tensor) or value.ndim != 0 or not value.requires_grad:
            raise ValueError("compute_loss must return a differentiable scalar")
        detached = job.group.reduce_loss(value)
        if not math.isfinite(detached):
            if parallel.active():
                with attention(runtime):
                    job.group.backward(torch.nan_to_num(value) * 0)
            job.optimizer.zero_grad(set_to_none=True)
            job.telemetry.emit(step=job.step, lossIssue="nan" if math.isnan(detached) else "inf")
            return None
        if detached < 0:
            raise ValueError("training loss must be nonnegative")
        total += detached / parts
        term = value / parts
        if job.scaler is not None:
            term = job.scaler.scale(term)
        with attention(runtime):
            job.group.backward(term)
    return total


def _step(job: Session, observe: bool) -> tuple[float, dict | None] | None:
    if job.scaler is not None:
        job.scaler.unscale_(job.optimizer)
    limit = job.cfg["optimizer"]["maxGradNorm"]
    params = [v.tensor for v in job.network.members.values() if v.tensor.grad is not None]
    norm = job.group.clip(params, limit or float("inf")).item()
    if not math.isfinite(norm) and job.scaler is None:
        raise FloatingPointError("nonfinite gradient")
    if not norm and job.health.last_moved <= job.start_step:
        # Decoupled AdamW decay can move parameters even for a detached zero
        # objective. It cannot stand in for a data-driven learning update.
        if any(job.cfg["network"][k] for k in ("moduleDropout", "rankDropout", "networkDropout")):
            if job.scaler is not None:
                job.scaler.update()
            return None
        raise RuntimeError("initial gradients are all zero")
    snapshot = None
    if observe:
        with job.group.full(grads=True):
            snapshot = job.health.snapshot(job.network)
    if job.device.type == "cuda" and job.cfg["runtime"].get("cpuOffload"):
        # unscale_ above recorded overflow once for the entire optimizer. Do not
        # advance any chunk if a different chunk has nonfinite gradients.
        if math.isfinite(norm):
            step_offloaded(job.optimizer)
        if job.scaler is not None:
            job.scaler.update()
        if not math.isfinite(norm):
            return None
    elif job.scaler is None:
        job.group.step(job.optimizer)
    else:
        previous = job.scaler.get_scale()
        job.scaler.step(job.optimizer)
        job.scaler.update()
        if job.scaler.get_scale() < previous:
            return None
    job.step += 1
    health = None
    if observe or job.ema is not None:
        with job.group.full(grads=observe):
            if observe:
                health = job.health.measure(job.step, job.network, snapshot, norm,
                                            job.cfg["optimizer"].get("gradExplodeThreshold", 10))
            job.update_ema()
    job.scheduler.step()
    return norm, health


def _due(step: int, interval: int) -> bool:
    return bool(interval and step and step % interval == 0)


def _boundary(job: Session, sample: Callable | None, epoch: int, stop: bool) -> TrainResult | None:
    save, sampling = job.cfg["saving"], job.cfg["sampling"]
    commands = parallel.primary(job.inbox.claim(job.step))
    kinds = {cmd.kind for cmd in commands}
    completed = job.step >= job.cfg["steps"]
    terminal = "pause" if "pause" in kinds else ("graceful_stop" if stop or "graceful_stop" in kinds else None)
    if completed:
        terminal = "completed"
    for cmd in commands:
        if cmd.kind == "patch_params":
            if completed:
                job.inbox.ack(cmd, job.step, "too_late")
            else:
                try:
                    job.update(cmd.values)
                except (TypeError, ValueError, OverflowError):
                    job.inbox.ack(cmd, job.step, "rejected")
                else:
                    job.inbox.ack(cmd, job.step, paramPatched=cmd.values)
        if cmd.kind == "sample_now":
            if sample is None:
                job.inbox.ack(cmd, job.step, "unavailable")
            else:
                preview = render_preview(job, sample, {**sampling, "prompt": "", **cmd.values})
                job.inbox.ack(cmd, job.step, samplePath=wire_path(preview, job.run))
    at = epoch if sampling["intervalUnit"] == "epochs" else job.step
    if sampling["enabled"] and _due(at, sampling["every"]) and terminal not in ("pause", "graceful_stop"):
        for i, prompt in enumerate(sampling["prompts"]):
            options = {**sampling, "prompt": prompt}
            if sampling.get("walkSeed") and options.get("seed") is not None:
                options["seed"] = (options["seed"] + i + job.step) % 2147483648
            render_preview(job, sample, options)
    periodic = _due(job.step, save["saveEverySteps"]) or _due(epoch, save["saveEveryEpochs"])
    if terminal or periodic or "save_now" in kinds:
        require = terminal in ("pause", "graceful_stop") or (
            save["saveStateOnEnd"] if completed else save["saveState"])
        job.commit(terminal or ("manual" if "save_now" in kinds else "periodic"), require_state=require)
    for cmd in commands:
        if cmd.kind in ("pause", "graceful_stop", "save_now"):
            status = "applied" if cmd.kind in ("save_now", terminal) else "superseded"
            job.inbox.ack(cmd, job.step, status)
    if not terminal:
        return None
    if terminal == "pause" and not job.saved.state:
        raise RuntimeError("pause requires a complete state")
    status = {"pause": "paused", "graceful_stop": "stopped", "completed": "completed"}[terminal]
    job.telemetry.emit(step=job.step, totalSteps=job.cfg["steps"], paused=status == "paused",
                       status=status, **job.saved.event())
    return TrainResult(status, 75 if status == "paused" else 0, job.step, job.saved.weights, job.saved.state,
                       job.retention.deferred)


def _loop(job: Session, compute_loss, sample, stop_requested, validate_model) -> TrainResult:
    failures = 0
    total = job.cfg["steps"]
    while job.step < total:
        start = time.perf_counter()
        if not job.network.assign_step(job.step):
            raise RuntimeError("all parameters frozen before requested updates")
        previous = job.micro
        # Epoch mode budgets real batches. If a partial attempt is skipped,
        # retry the data without undoing loss-scaler adjustments or dropout RNG.
        epoch_mode = job.cfg.get("horizonMode") == "epochs"
        cursor = deepcopy(job.batches.state_dict()) if epoch_mode else None
        loss = _loss(job, compute_loss)
        if loss is None:
            if epoch_mode:
                job.batches.load_state_dict(cursor)
                job.micro = previous
            failures += 1
            if failures >= 3:
                job.telemetry.emit(step=job.step, alert="NAN_LOSS")
                raise FloatingPointError("three nonfinite losses")
            continue
        proposed = job.step + 1
        epoch = 0
        if job.count and job.micro // job.count > previous // job.count:
            epoch = job.micro // job.count
        save = job.cfg["saving"]
        stop = parallel.bit(bool(stop_requested and stop_requested()), job.device)
        observe = (proposed in (job.start_step + 1, total) or stop or proposed % 25 == 0
                   or bool(job.health.stalled_since) or _due(proposed, save["saveEverySteps"])
                   or _due(epoch, save["saveEveryEpochs"]) or any(job.inbox.root.glob("*.json")))
        metrics = _step(job, parallel.bit(observe, job.device))
        if metrics is None:
            if epoch_mode:
                job.batches.load_state_dict(cursor)
                job.micro = previous
            failures += 1
            if failures >= 8:
                if job.scaler is None:
                    raise RuntimeError("initial gradients are all zero after dropout retries")
                raise FloatingPointError("repeated skipped optimizer updates")
            continue
        failures = 0
        norm, health = metrics
        rates = job.scheduler.lr_map()
        duration = time.perf_counter() - start
        fields = {"step": job.step, "totalSteps": total, "loss": loss,
                  "lr": next(iter(rates.values())), "lrMap": rates, "gradNorm": norm,
                  "speedText": f"{duration:.3f}s/it", "etaSec": round((total - job.step) * duration)}
        if job.count:
            fields["epoch"] = 1 + (job.micro - 1) // job.count
        if health:
            if validate_model is not None and (job.step % 25 == 0 or job.step == total):
                with job.group.full(), job.preview(0):
                    evaluation = float(validate_model(job.model, job.step, job.cfg))
                fields["validationLoss"] = evaluation
                if job.health.add_validation(loss, evaluation) and health["status"] == "normal":
                    health["status"] = "overfit"
                    fields["alert"] = "OVERFIT_SIGNAL"
            fields["layerHealth"] = health
            if health["status"] == "zero_grad":
                fields["alert"] = "GRAD_ZERO"
        if norm > job.cfg["optimizer"].get("gradExplodeThreshold", 10):
            fields["alert"] = "GRAD_EXPLODE"
        fields.update(device_metrics(job))
        job.telemetry.emit(**fields)
        result = _boundary(job, sample, epoch, stop)
        if result:
            return result
    raise RuntimeError("no optimizer update performed")


def train(cfg: dict, *, model: nn.Module, target_modules: Targets, batches, compute_loss: Callable,
          run_dir: Path | str, fingerprint: str, sample: Callable | None = None,
          stream: TextIO | None = None, stop_requested: Callable[[], bool] | None = None,
          optimizer_classes: Mapping[str, type[torch.optim.Optimizer]] | None = None,
          validate_model: Callable[[nn.Module, int, dict], float] | None = None,
          can_prune: Callable[[Saved], bool] | None = None) -> TrainResult:
    """Train a freshly loaded model. Raise on failure rather than emitting fake completion.

    batches must be a checkpointable iterator. compute_loss(model, batch, cfg)
    returns a scalar tensor. sample(model, options, output_path) writes a PNG.
    The caller owns pack loading, base model validation and the data fingerprint.
    A retention callback must attest transfer integrity and the absence of live
    references. Without explicit confirmation all previous snapshots are retained.
    """
    options = prepare(cfg, batches)
    if options["sampling"]["enabled"] and (sample is None or not options["sampling"]["prompts"]):
        raise ValueError("scheduled previews require a sampler and prompts")
    device = next(model.parameters()).device
    if device.type not in ("cpu", "cuda"):
        raise ValueError("unsupported training device")
    run = directory(Path(run_dir).absolute())
    seed = options.get("seed")
    if seed is None:
        seed = parallel.primary(secrets.randbits(31))
    with random_state.isolated(device, seed, options.get("deterministic")):
        try:
            session = Session(options, model, target_modules, batches, run, fingerprint, device, stream,
                              optimizer_classes, can_prune)
            return _loop(session, compute_loss, sample, stop_requested, validate_model)
        except Exception as exc:
            from .failure import safe_failure
            Telemetry(stream).emit(status="failed", error=safe_failure(exc),
                                   oomDetected=isinstance(exc, torch.OutOfMemoryError))
            raise
