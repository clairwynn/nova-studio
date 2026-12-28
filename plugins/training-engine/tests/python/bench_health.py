"""CPU-only diagnostic cost on the three reduced models. See docs/MODEL_PROFILE_DEBUGGING.md."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
from time import perf_counter_ns, thread_time_ns
from unittest.mock import patch

os.environ.update(CUDA_VISIBLE_DEVICES="", HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                  HF_HUB_DISABLE_TELEMETRY="1", TOKENIZERS_PARALLELISM="false", OMP_NUM_THREADS="1")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_small_families import build_repo, run_worker, torch, write_job
from stelaxis_train import trainer
from stelaxis_train.health import Health


def thread_counter():
    # Short blocks can fall between two Windows scheduler ticks. Count per-thread
    # cycles there and report the fraction directly, without converting it to time.
    if sys.platform != "win32":
        return thread_time_ns, "ns"
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetCurrentThread.restype = wintypes.HANDLE
    query = kernel.QueryThreadCycleTime
    query.argtypes = [wintypes.HANDLE, ctypes.POINTER(ctypes.c_ulonglong)]
    query.restype = wintypes.BOOL
    thread = kernel.GetCurrentThread()
    count = ctypes.c_ulonglong()

    def cycles():
        if not query(thread, ctypes.byref(count)):
            raise ctypes.WinError(ctypes.get_last_error())
        return count.value

    return cycles, "cycles"


def measure(family: str, steps: int = 100):
    # Measure the actual optimizer loop. Do not count data preparation, file writes,
    # validation, preview generation, model loading or additional sleeps as compute.
    counter, unit = thread_counter()
    samples = {"loss": [], "step": [], "snapshot": [], "measure": []}

    def timed(label, fn):
        def call(*args, **kwargs):
            start = perf_counter_ns(), counter()
            result = fn(*args, **kwargs)
            samples[label].append((perf_counter_ns() - start[0], counter() - start[1]))
            return result
        return call

    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp).resolve()
        repo = build_repo(base, family)
        folder = base / "bench"
        cfg = write_job(folder, repo, family)
        cfg["steps"] = steps
        cfg["sampling"]["enabled"] = False
        cfg["saving"]["saveEverySteps"] = 60
        (folder / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        with (patch.object(trainer, "_loss", timed("loss", trainer._loss)),
              patch.object(trainer, "_step", timed("step", trainer._step)),
              patch.object(Health, "snapshot", timed("snapshot", Health.snapshot)),
              patch.object(Health, "measure", timed("measure", Health.measure))):
            rc, events = run_worker("run", folder)
        observed = [e["step"] for e in events if "layerHealth" in e]
        if rc or events[-1].get("status") != "completed" or events[-1]["step"] != steps:
            raise RuntimeError("training did not complete")
        if not {1, 25, 50, 60, 75, 100} <= set(observed) or len(samples["step"]) != steps:
            raise RuntimeError("missing health sample or optimizer step")
        if len(samples["measure"]) != len(observed) or len(samples["snapshot"]) != len(observed):
            raise RuntimeError("missing timing sample")

    def timing(index):
        def total(*names):
            return sum(pair[index] for name in names for pair in samples[name])
        active = total("loss", "step")
        diagnostics = total("snapshot", "measure")
        if not 0 < diagnostics < active:
            raise RuntimeError(f'invalid counter {index}: {diagnostics} / {active}')
        percentage = 100 * diagnostics / (active - diagnostics)
        if index == 1 and unit == "cycles":
            return dict(computeCycles=active, healthCycles=diagnostics, overheadPct=percentage)
        return dict(computeMs=active / 1e6, healthMs=diagnostics / 1e6, overheadPct=percentage)

    wall, cpu = timing(0), timing(1)
    return dict(family=family, device="cpu", reduced=True, steps=steps, observed=observed, wall=wall, thread=cpu,
                passed=max(wall["overheadPct"], cpu["overheadPct"]) < 2)


if __name__ == "__main__":
    torch.set_num_threads(1)
    if torch.cuda.is_available():
        raise RuntimeError("requires isolated CPU fixtures")
    passed = True
    for name in ("krea2", "moss_image", "anima"):
        result = measure(name)
        print(json.dumps(result), flush=True)
        passed = passed and result["passed"]
    raise SystemExit(0 if passed else 1)
