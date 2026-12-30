"""Single-host process supervision. Every child must confirm the same terminal code."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import timedelta
import os
from pathlib import Path
import secrets
import signal
import subprocess
import sys
import tempfile
import time


def strategy(runtime):
    mode = runtime.get("distributedMode", "single")
    size = runtime.get("numProcesses", 1)
    if type(size) is not int or not 1 <= size <= 64:
        raise ValueError("invalid parallel worker count")
    if mode not in {"single", "ddp", "fsdp", "deepspeed"} or (mode == "single") != (size == 1):
        raise ValueError("distributed strategy and worker count disagree")
    options = runtime.get("distributedArgs", {})
    if not isinstance(options, dict):
        raise ValueError("distributedArgs must be an object")
    supported = {"timeoutSec", "backend"}
    supported |= {"ddp": {"bucket_cap_mb", "find_unused_parameters"},
                  "fsdp": {"limit_all_gathers", "forward_prefetch"},
                  "deepspeed": {"zero_optimization", "steps_per_print", "wall_clock_breakdown"}}.get(mode, set())
    if mode != "single" and (set(options) - supported or options.get("backend", "auto") not in ("auto", "nccl", "gloo")):
        raise ValueError("unsupported distributed options")
    if mode == "fsdp" and (runtime.get("quantizeMode", "none") != "none" or
                           any(runtime.get(k) for k in ("layerOffload", "cpuOffload", "blocksToSwap"))):
        raise ValueError("FSDP requires unquantized device-resident weights and optimizer states")
    if mode == "deepspeed":
        zero = options.get("zero_optimization", {"stage": 0})
        if zero != {"stage": 0} or runtime.get("mixedPrecision") == "fp16":
            raise ValueError("DeepSpeed supports replicated optimizer states with FP32 or BF16 autocast")
    timeout = options.get("timeoutSec", 600)
    if type(timeout) is not int or not 10 <= timeout <= 3600:
        raise ValueError("invalid collective timeout")
    return mode, size


def supervise(runtime, command, cwd, *, env=None):
    """Run on one machine using a private predefined rendezvous, without a TCP store."""
    mode, size = strategy(runtime)
    if mode == "single":
        raise ValueError("a distributed strategy is required")
    workers = []
    startup = time.monotonic() + runtime.get("distributedArgs", {}).get("timeoutSec", 600)
    parent = os.environ.copy() if env is None else env.copy()
    shared_seed = str(secrets.randbelow(2**31))
    stopped_at = None

    def stop(_sig=None, _frame=None):
        nonlocal stopped_at
        if stopped_at is not None:
            return
        stopped_at = time.monotonic()
        for p in workers:
            if p.poll() is None:
                p.terminate()

    with tempfile.TemporaryDirectory(prefix="stelaxis-collective-") as folder:
        store = str(Path(folder).resolve() / "store")
        old = {s: signal.signal(s, stop) for s in (signal.SIGTERM, signal.SIGINT)}
        try:
            for rank in range(size):
                if stopped_at is not None:
                    raise InterruptedError("launch cancelled")
                settings = dict(parent, RANK=str(rank), LOCAL_RANK=str(rank), WORLD_SIZE=str(size),
                                STELAXIS_GROUP_FILE=store, STELAXIS_GROUP_SEED=shared_seed,
                                OMP_NUM_THREADS=parent.get("OMP_NUM_THREADS","1"))
                workers.append(subprocess.Popen(command, env=settings, cwd=cwd, stdin=subprocess.DEVNULL,
                                                stdout=None if rank == 0 else subprocess.DEVNULL))
            ready = False
            while True:
                if not ready:
                    ready = all((Path(folder) / ("ready-" + str(i))).exists() for i in range(size))
                    if not ready and time.monotonic() >= startup:
                        raise TimeoutError("local workers did not join the process group")
                results = [p.poll() for p in workers]
                if all(v is not None for v in results):
                    if len(set(results)) == 1 and results[0] in (0, 75):
                        return results[0]
                    return 1
                if any(v not in (None, 0, 75) for v in results):
                    stop()
                if stopped_at is not None and time.monotonic() - stopped_at > 90:
                    return 1
                time.sleep(.1)
        finally:
            for sig, handler in old.items():
                signal.signal(sig, handler)
            for p in workers:
                if p.poll() is None:
                    p.kill()
                p.wait()


def launch(runtime, argv):
    return supervise(runtime, [sys.executable, "-B", "-m", "stelaxis_train.cli", *argv],
                     Path(__file__).resolve().parents[1])


@contextmanager
def process_group(runtime):
    import torch
    import torch.distributed as dist
    mode, size = strategy(runtime)
    cuda = torch.cuda.is_available()
    if mode == "single":
        yield
        return
    rank = int(os.environ["RANK"])
    file = Path(os.environ["STELAXIS_GROUP_FILE"])
    if (not file.is_absolute() or file.name != "store" or not file.parent.name.startswith("stelaxis-collective-")
            or file.resolve() != file or not 0 <= rank < size or int(os.environ["WORLD_SIZE"]) != size
            or int(os.environ["LOCAL_RANK"]) != rank):
        raise ValueError("invalid worker identity")
    if cuda:
        if size > torch.cuda.device_count():
            raise ValueError("not enough visible CUDA devices")
        torch.cuda.set_device(rank)
    elif mode == "deepspeed":
        raise ValueError("DeepSpeed requires a CUDA environment")
    options = runtime.get("distributedArgs", {})
    backend = options.get("backend", "auto")
    if backend == "auto":
        backend = "nccl" if cuda and dist.is_nccl_available() else "gloo"
    if backend == "gloo" and os.name == "nt":
        # The Windows adapter alias may prefer IPv6. Bind only IPv4 localhost.
        backend = "stelaxis_local_gloo"
        if backend.upper() not in dist.Backend._plugins:
            def local_gloo(store, index, count, timeout):
                group = dist.ProcessGroupGloo
                settings = group._Options()
                settings._timeout = timeout
                settings._devices = [group.create_device(hostname="127.0.0.1")]
                settings._threads = 2
                return group(store, index, count, settings)
            dist.Backend.register_backend(backend, local_gloo, devices=["cpu","cuda"] if cuda else ["cpu"])
    elif backend == "gloo" and sys.platform.startswith("linux"):
        os.environ["GLOO_SOCKET_IFNAME"] = "lo"
    if backend == "nccl" and not cuda:
        raise ValueError("NCCL requires CUDA")
    # FileStore reopens its path. Windows native builds can reject non-ASCII
    # absolute filenames even after the file URI has been decoded correctly.
    old = Path.cwd()
    try:
        name = str(file)
        if os.name == "nt" and not name.isascii():
            if file.drive == old.drive:
                name = os.path.relpath(file, old)
            if not name.isascii():
                os.chdir(file.parent)
                name = file.name
            if Path(name).resolve() != file:
                raise ValueError("unexpected collective path")
        store = dist.FileStore(name, size)
        dist.init_process_group(backend=backend, store=store, world_size=size, rank=rank,
                                timeout=timedelta(seconds=options.get("timeoutSec", 600)))
        try:
            (file.parent / ("ready-" + str(rank))).touch(exist_ok=False)
            yield
        finally:
            dist.destroy_process_group()
            del store
    finally:
        if Path.cwd() != old:
            os.chdir(old)
