"""Collectives for a single managed, local training group."""
from __future__ import annotations

from contextlib import nullcontext
import io
import os
from pathlib import Path
import random
import tempfile

import numpy as np
import torch
import torch.distributed as dist
from torch import nn

from .workers import strategy


def active():
    return dist.is_available() and dist.is_initialized() and dist.get_world_size() > 1


def rank():
    return dist.get_rank() if active() else 0


def world():
    return dist.get_world_size() if active() else 1


def seed():
    return int(os.environ["STELAXIS_GROUP_SEED"]) if active() else None


def bit(value, device):
    if not active():
        return value
    flag = torch.tensor(int(value), dtype=torch.int32, device=device)
    dist.all_reduce(flag, op=dist.ReduceOp.MAX)
    return bool(flag.item())


def primary(value):
    if not active():
        return value
    entry = [value if rank() == 0 else None]
    dist.broadcast_object_list(entry, src=0)
    return entry[0]


def distributed_state(value):
    if not active():
        return value
    # Only trusted local workers in this launcher join the rendezvous.
    entries = [None] * world()
    dist.all_gather_object(entries, value)
    return {"per_rank": entries}


def local_state(value):
    if not active():
        return value
    entries = value.get("per_rank") if isinstance(value, dict) else None
    if not isinstance(entries, list) or len(entries) != world():
        raise ValueError("checkpoint is missing one or more worker states")
    return entries[rank()]


def seed_worker(device):
    if active():
        value = (torch.initial_seed() + 65537 * rank()) % 2**31
        random.seed(value)
        np.random.seed(value)
        torch.random.default_generator.manual_seed(value)
        if device.type == "cuda":
            torch.cuda.manual_seed(value)


class Objective(nn.Module):
    """The distributed forward includes the active adapter and the pack-specific loss."""
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, compute_loss, batch, cfg):
        return compute_loss(self.model, batch, cfg)


def optimizer_snapshot(optimizer):
    """Encode an unbounded growth rate without allowing non-finite checkpoint numbers."""
    state = optimizer.state_dict()
    groups = []
    for row in state["param_groups"]:
        if type(row.get("growth_rate")) is float and row["growth_rate"] == float("inf"):
            row = dict(row, growth_rate={"version": 1, "limit": "unbounded"})
        groups.append(row)
    return dict(state, param_groups=groups)


def restore_snapshot(optimizer, state):
    groups = []
    for row, live in zip(state["param_groups"], optimizer.param_groups, strict=True):
        limit = row.get("growth_rate")
        if isinstance(limit, dict):
            if limit != {"version": 1, "limit": "unbounded"} or live.get("growth_rate") != float("inf"):
                raise ValueError("unexpected growth limit in optimizer state")
            row = dict(row, growth_rate=float("inf"))
        groups.append(row)
    optimizer.load_state_dict(dict(state, param_groups=groups))


class Group:
    def __init__(self, cfg, model, device, binding):
        runtime = cfg["runtime"]
        self.mode, self.size = strategy(runtime)
        if self.size != world():
            raise ValueError("parallel job requires its managed process group")
        self.primary = rank() == 0
        self.device = device
        self.module = None
        self.sharded = self.mode == "fsdp"
        self.args = {k: v for k, v in runtime.get("distributedArgs", {}).items()
                     if k not in ("timeoutSec", "backend")}
        if not active():
            return
        if len(set(distributed_state(binding)["per_rank"])) != 1:
            raise ValueError("model or dataset identity varies across ranks")
        if self.mode == "ddp":
            from torch.nn.parallel import DistributedDataParallel as DDP
            if cfg["network"].get("freezeSchedule"):
                raise ValueError("dynamic freezing requires a single process")
            ids = [torch.cuda.current_device()] if device.type == "cuda" else None
            self.module = DDP(Objective(model), device_ids=ids, broadcast_buffers=False, **self.args)
        elif self.sharded:
            from torch.distributed.fsdp import FullyShardedDataParallel as FSDP
            if cfg["network"].get("freezeSchedule") or runtime["mixedPrecision"] == "fp16":
                raise ValueError("FSDP requires static trainable groups and BF16 or FP32")
            blocks = {block for name, layers in model.named_modules()
                      if isinstance(layers, torch.nn.ModuleList) and name.split(".")[-1] in ("transformer_blocks", "layers")
                      for block in layers}
            # FSDP1 flattens tensors of one dtype per unit. Isolate FP32 norms and adapters
            # inside BF16 blocks without excluding the frozen backbone from sharding.
            main_dtype = next((p.dtype for p in model.parameters() if p.is_floating_point() and not p.requires_grad),
                              torch.float32)
            def wrap(module, recurse, nonwrapped_numel):
                return recurse or module in blocks or any(p.dtype != main_dtype for p in module.parameters(recurse=False))
            self.module = FSDP(Objective(model), device_id=device, use_orig_params=True,
                               auto_wrap_policy=wrap, **self.args)

    def attach(self, model, optimizer, cfg):
        if self.mode != "deepspeed":
            return
        import deepspeed
        if cfg["network"].get("freezeSchedule"):
            raise ValueError("DeepSpeed requires static trainable groups")
        config = {"train_micro_batch_size_per_gpu": cfg["batchSize"], "gradient_accumulation_steps": 1,
                  "gradient_clipping": 0.0, "zero_optimization": {"stage": 0}, **self.args}
        engine, updated, _, _ = deepspeed.initialize(model=Objective(model), optimizer=optimizer,
                                                config=config, dist_init_required=False)
        if updated is not optimizer:
            raise RuntimeError("unsupported optimizer wrapping strategy")
        self.module = engine

    def loss(self, call, job, batch):
        return call(job.model, batch, job.cfg) if self.module is None else self.module(call, batch, job.cfg)

    def reduce_loss(self, value):
        result = value.detach().float().clone() if active() else value.detach()
        if active():
            dist.all_reduce(result)
            result.div_(self.size)
        return result.item()

    def backward(self, loss):
        if self.mode == "deepspeed":
            self.module.backward(loss)
        else:
            loss.backward()

    def step(self, optimizer):
        if self.mode == "deepspeed":
            self.module.step()
        else:
            optimizer.step()

    def full(self, *, write=False, grads=False):
        if not self.sharded:
            return nullcontext()
        from torch.distributed.fsdp import FullyShardedDataParallel as FSDP
        return FSDP.summon_full_params(self.module, writeback=write, with_grads=grads)

    def clip(self, parameters, limit):
        if self.sharded:
            return self.module.clip_grad_norm_(limit)
        if not parameters:
            raise RuntimeError("no parameter received a gradient")
        return torch.nn.utils.clip_grad_norm_(parameters, limit, error_if_nonfinite=False)

    @staticmethod
    def layout(optimizer):
        return [[(tuple(p.shape), str(p.dtype)) for p in g["params"]] for g in optimizer.param_groups]

    def optimizer_state(self, optimizer):
        if not self.sharded:
            return optimizer_snapshot(optimizer)
        # Preserve each original optimizer slot. Consolidation through FSDP's
        # full optimizer export can alias moment buffers on CPU. This is a
        # single-host launcher with a private directory shared by all ranks.
        from .checkpoints.codec import encode, decode
        root = Path(os.environ["STELAXIS_GROUP_FILE"]).parent
        with tempfile.TemporaryDirectory(prefix="optimizer-", dir=root) as work:
            folder = Path(work)
            encode(folder, {"layout": self.layout(optimizer), "slots": optimizer_snapshot(optimizer)})
            paths = distributed_state(folder.name)["per_rank"]
            states = []
            if self.primary:
                for name in paths:
                    source = root / name
                    if source.parent != root or source.resolve() != source or not name.startswith("optimizer-"):
                        raise ValueError("unsafe optimizer checkpoint")
                    states.append(decode(source))
            dist.barrier()
            return {"per_rank": states}

    def restore_optimizer(self, optimizer, state):
        if self.sharded:
            local = local_state(state)
            if local["layout"] != self.layout(optimizer):
                raise ValueError("optimizer shards do not match this model")
            state = local["slots"]
        restore_snapshot(optimizer, state)


class PassiveInbox:
    def __init__(self, root, seen):
        self.root, self.seen = root, set(seen)

    def claim(self, step):
        return None

    def ack(self, *args, **kwargs):
        pass


class Sink(io.TextIOBase):
    def write(self, text):
        return len(text)
