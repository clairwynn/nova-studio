"""Command-line boundary for the isolated training worker."""
from __future__ import annotations

import argparse
import contextlib
from functools import partial
import importlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time

from .config import Job, load_job

ENGINE = "stelaxis.training-engine"
SMOKE = "__STELAXIS_SMOKE_RESULT__"
INSPECT = "__STELAXIS_INSPECT__"
TELEMETRY = "__STELAXIS_TELEMETRY__"


def arguments(argv):
    parser = argparse.ArgumentParser(prog="stelaxis_train", allow_abbrev=False)
    parser.add_argument("command", choices=("run", "inspect", "smoke"))
    for name in ("config", "assets", "run-dir"):
        parser.add_argument("--" + name, type=Path, required=True)
    for name in ("probe-id", "run-id", "engine-id"):
        parser.add_argument("--" + name)
    parser.add_argument("--approved-optimizer")
    args = parser.parse_args(argv)
    ids = (args.run_id, args.probe_id, args.engine_id)
    if args.command == "smoke":
        if args.engine_id != ENGINE or not all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", x or "") for x in ids):
            parser.error("expected a run, probe and engine identity")
    elif any(v is not None for v in ids):
        parser.error("probe options require smoke")
    return args


def emit(marker, payload):
    line = marker + " " + json.dumps(payload, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    if len(line) >= 65536:
        raise ValueError("oversized response")
    print(line, flush=True)


@contextlib.contextmanager
def isolation():
    """No user credentials, Hub downloads, persistent compiler cache or inherited tokenizers."""
    with tempfile.TemporaryDirectory(prefix="stelaxis-probe-") as name:
        keys = ("HF_HOME", "HUGGINGFACE_HUB_CACHE", "HF_HUB_CACHE", "TRANSFORMERS_CACHE",
                "TORCH_HOME", "TORCHINDUCTOR_CACHE_DIR", "TRITON_CACHE_DIR", "XDG_CACHE_HOME",
                "CUDA_CACHE_PATH", "MPLCONFIGDIR", "TMP", "TEMP", "TMPDIR")
        env = {k: name for k in keys}
        env.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                   HF_HUB_DISABLE_IMPLICIT_TOKEN="1", TOKENIZERS_PARALLELISM="false", PYTHONDONTWRITEBYTECODE="1")
        secret = [k for k in os.environ if re.search(r"(TOKEN|PASSWORD|API_KEY|SECRET|COOKIE|AUTHORIZATION)", k, re.I)]
        previous = {k: os.getenv(k) for k in (*env, *secret)}
        old_temp = tempfile.tempdir
        try:
            tempfile.tempdir = name
            os.environ.update(env)
            for k in secret:
                os.environ.pop(k, None)
            yield Path(name)
        finally:
            tempfile.tempdir = old_temp
            for k, value in previous.items():
                if value is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = value


def inspect_job(job: Job):
    from .model_packs.sources import inspect, resolve_source
    report = inspect(resolve_source(job.family, job.assets), job.decision)
    emit(INSPECT, report)
    return 0


def training_inputs(job: Job, device, smoke=False):
    from .data import ImageBatches
    from .data.index import digest
    from .model_packs.base import BaseModelPack
    from .model_packs.sources import authorize, resolve_source
    from .training_options import prepare

    cfg = job.config
    if smoke:
        cfg["caching"] = {**cfg.get("caching", {}), "cacheDirOverride": "", "cacheLatentsToDisk": False}
    batches = ImageBatches(cfg, alignment=16)
    prepare(cfg, batches)
    module = importlib.import_module(".model_packs.builtin." + cfg["modelPackId"] + ".adapter", __package__)
    if Path(module.__file__).resolve() != job.pack_dir / "adapter.py":
        raise ValueError("unexpected adapter path")
    pack = module.Pack()
    if not isinstance(pack, BaseModelPack) or pack.pack_id != job.family:
        raise ValueError("pack must implement the selected model family")
    source = resolve_source(job.family, job.assets)
    if cfg["modelPackId"] != job.family:
        authorize(source, job.decision)
    components = pack.load_components(job.assets, cfg, decision=job.decision, device=device)
    if not components.binding or components.binding != job.decision["artifactSha256"] or source.fingerprint() != components.binding:
        raise ValueError("model content changed during load")
    pack.configure_cache(cfg, components, job.root)
    names = pack.target_linear_modules(components)
    targets = {name: "te1" if name.startswith("text_encoder.") else "main" for name in names}
    key = digest([components.binding, batches.fingerprint, job.pack_digest, job.decision["variant"]])

    def sample(model, options, path):
        if model is not components.trainable:
            raise ValueError("sample requested against wrong model")
        image = pack.generate_sample(options["prompt"], components, options)
        image.save(path, format="PNG")

    return dict(model=components.trainable, target_modules=targets, batches=batches, sample=sample,
                compute_loss=partial(pack.batch_loss, components=components), fingerprint=key)


def approved_optimizer(name, approved):
    """The host grants a single exact import; user configuration is data only."""
    if "." not in name:
        if approved is not None:
            raise ValueError("optimizer approval mismatch")
        return None
    if name != approved or not all(part.isidentifier() for part in name.split(".")):
        raise ValueError("missing approval for optimizer import")
    from importlib import import_module
    from torch.optim import Optimizer
    from .optimizers import Automagic, Lion, CAME, ScheduleFreeAdamW
    module, _, constructor = name.rpartition(".")
    if module == "stelaxis_train.optimizers":
        entry = {c.__name__: c for c in (Automagic, Lion, CAME, ScheduleFreeAdamW)}.get(constructor)
    else:
        entry = getattr(import_module(module), constructor)
    if not isinstance(entry, type) or not issubclass(entry, Optimizer):
        raise ValueError("expected a torch optimizer class")
    return {name: entry}


def execute(args, job, scratch):
    import torch
    from .control import training_signals
    from .trainer import smoke_one_step, train

    smoke = args.command == "smoke"
    device = "cuda" if torch.cuda.is_available() else "cpu"
    if device == "cuda":
        torch.cuda.reset_peak_memory_stats()
        tf32 = job.config.get("runtime", {}).get("allowTf32", True) and not job.config.get("deterministic")
        torch.backends.cuda.matmul.allow_tf32 = tf32
        torch.backends.cudnn.allow_tf32 = tf32
    else:
        torch.set_num_threads(1)
    with training_signals() as stop:
        approved = approved_optimizer(job.config.get("optimizer", {}).get("type", "adamw"), args.approved_optimizer)
        inputs = training_inputs(job, device, smoke)
        inputs["optimizer_classes"] = approved
        inputs.update(run_dir=scratch if smoke else job.root, stop_requested=stop.is_set)
        if not smoke:
            return train(job.config, **inputs).exit_code
        if device == "cuda":
            torch.cuda.synchronize()
        before = time.perf_counter()
        record = smoke_one_step(job.config, **inputs)
        if device == "cuda":
            torch.cuda.synchronize()
            record.update(peakVramGb=torch.cuda.max_memory_allocated()/2**30, peakVramSource="cuda_max_memory")
        elapsed = time.perf_counter() - before
        if record["optimizerSteps"] != 1 or record["endStep"] - record["startStep"] != 1:
            raise RuntimeError("expected a single optimizer update")
        record.update(version=1, kind="one_step_train", status="ok", engine=ENGINE, runId=args.run_id,
                      probeId=args.probe_id, cuda=device == "cuda", executedSteps=record["optimizerSteps"],
                      totalSteps=record["endStep"], stepDurationSec=elapsed, stepEvidenceSource="pytorch_hooks",
                      savedCheckpoints=0, isolatedOutputDir=scratch.name)
        emit(SMOKE, record)
        return 0


def main(argv=None):
    args = arguments(argv)
    try:
        job = load_job(args)
        if args.command == "inspect":
            return inspect_job(job)
        from .workers import launch, process_group, strategy
        runtime = job.config.get("runtime", {})
        _, workers = strategy(runtime)
        if workers > 1 and not os.getenv("STELAXIS_GROUP_FILE"):
            return launch(runtime, sys.argv[1:] if argv is None else argv)
        with isolation() as scratch, process_group(runtime):
            return execute(args, job, scratch)
    except Exception as exc:
        kind = type(exc).__name__
        if args.command == "smoke":
            emit(SMOKE, dict(version=1, kind="one_step_train", status="error", engine=ENGINE, runId=args.run_id,
                             probeId=args.probe_id, executedSteps=0, reason=kind))
        elif args.command == "inspect":
            emit(INSPECT, dict(can_train=False, train_gate="block_invalid_input", reason_codes=[kind]))
        else:
            emit(TELEMETRY, dict(status="failed", error=kind, oomDetected="OutOfMemory" in kind))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
