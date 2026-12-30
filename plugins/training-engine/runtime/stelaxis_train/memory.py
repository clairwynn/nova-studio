"""Frozen linear storage, block streaming and optimizer-state residency."""
from __future__ import annotations
from contextlib import contextmanager
import re
import time
import torch
from torch import nn
import torch.nn.functional as F

_FORMATS = {"none", "fp8", "qfloat8", "int8", "nf4"}


def nf4_values(device):
    # Quantiles of a standard normal distribution, with an exact zero.
    edge = 0.9677083
    high = torch.linspace(.5, edge, 9, dtype=torch.float64)
    low = torch.linspace(.5, edge, 8, dtype=torch.float64)[1:]
    z = torch.erfinv(2 * torch.cat((-low.flip(0)+1, high)) - 1)
    return (z / z[-1]).to(device=device, dtype=torch.float32)


def pack_weights(weights, mode, granularity):
    if mode not in _FORMATS or granularity not in ("tensor","row","channel"):
        raise ValueError("unsupported frozen layer representation")
    if mode == "none":
        return weights.detach(), None
    values = weights.detach().float()
    if values.ndim != 2 or not torch.isfinite(values).all():
        raise ValueError("expected a finite linear weight")
    axis = {"tensor":(0,1),"row":1,"channel":0}[granularity]
    limit = 127 if mode == "int8" else 1 if mode == "nf4" else 448
    scale = values.abs().amax(dim=axis, keepdim=True).clamp_min(1e-30) / limit
    values = (values / scale).clamp(-limit,limit)
    if mode == "int8":
        stored = values.round().to(torch.int8)
    elif mode == "nf4":
        table = nf4_values(values.device)
        codes = torch.bucketize(values.flatten(), (table[1:] + table[:-1])/2).to(torch.uint8)
        codes = F.pad(codes, (0,codes.numel()%2))
        stored = codes[::2] | (codes[1::2] << 4)
    else:
        stored = values.to(torch.float8_e4m3fn)
    return stored, scale


class _Stream(torch.autograd.Function):
    @staticmethod
    def forward(ctx, x, layer):
        ctx.layer = layer
        ctx.input_dtype = x.dtype
        weight = layer.unpack(x.device)
        bias = layer.bias
        if bias is not None:
            bias = bias.to(device=x.device, non_blocking=True)
        return F.linear(x.to(weight.dtype), weight, bias)

    @staticmethod
    def backward(ctx, grad):
        weight = ctx.layer.unpack(grad.device)
        return (grad.to(weight.dtype) @ weight).to(ctx.input_dtype), None


class FrozenLinear(nn.Linear):
    """No dense copy is retained for backward. Only the input participates in autograd."""
    def __init__(self, layer, mode, granularity, device, stream):
        nn.Module.__init__(self)
        self.in_features, self.out_features = layer.in_features,layer.out_features
        self.mode, self.compute = mode, torch.device(device)
        self.precision = layer.weight.dtype
        self._prefetched = None
        resident = "cpu" if stream else self.compute
        codes, scale = pack_weights(layer.weight, mode, granularity)
        for name, data in (("codes",codes),("scale",scale),("bias",layer.bias)):
            value = data.detach().to(resident) if data is not None else None
            if stream and value is not None and self.compute.type == "cuda":
                value = value.pin_memory()
            self.register_buffer(name,value)
        self.register_buffer("levels",nf4_values(self.compute) if mode=="nf4" else None)

    def prefetch(self, stream):
        if self._prefetched is None and self.codes.is_pinned():
            with torch.cuda.stream(stream):
                codes = self.codes.to(self.compute, non_blocking=True)
                scale = self.scale.to(self.compute, non_blocking=True) if self.scale is not None else None
                self._prefetched = (stream.record_event(), codes, scale)

    def unpack(self, device):
        if self._prefetched is not None and torch.device(device).type == "cuda":
            event, packed, scale = self._prefetched
            self._prefetched = None
            current = torch.cuda.current_stream(device)
            current.wait_event(event)
            packed.record_stream(current)
            if scale is not None:
                scale.record_stream(current)
        else:
            packed = self.codes.to(device, non_blocking=True)
            scale = self.scale.to(device, non_blocking=True) if self.scale is not None else None
        if self.mode == "none":
            return packed
        if self.mode == "nf4":
            ids = torch.stack((packed & 15, packed >> 4),dim=1).flatten()
            packed = self.levels[ids[:self.out_features*self.in_features].long()].reshape(self.out_features,self.in_features)
        return (packed.float() * scale).to(self.precision)

    @property
    def weight(self):
        return self.unpack(self.compute)

    def forward(self, x):
        return _Stream.apply(x, self)


def stage_linear_layers(model, runtime, device, *, text=False):
    mode = runtime.get("quantizeMode","none")
    if text and not runtime.get("quantizeTextEncoder"):
        mode = "none"
    granularity = runtime.get("quantizeGranularity","tensor")
    from .quantization import KernelSelector, eligible
    kernels = KernelSelector(runtime, device)
    offload = bool(runtime.get("layerOffload")) and not text
    swap = 0 if text else runtime.get("blocksToSwap",0)
    if type(swap) is not int or swap < 0:
        raise ValueError("invalid CPU swap count")
    if mode == "none" and not offload and not swap:
        return model.to(device)
    blocks = next((getattr(model,k) for k in ("transformer_blocks","layers")
                   if isinstance(getattr(model,k,None),nn.ModuleList)),None)
    total = 0 if blocks is None else len(blocks)
    if swap > total:
        raise ValueError("requested more CPU blocks than the transformer contains")

    def apply(parent, prefix=""):
        for key, layer in list(parent.named_children()):
            name = prefix + key
            matched = re.match(r"(?:transformer_blocks|layers)\.(\d+)\.",name)
            stream = offload or (bool(matched) and int(matched.group(1))>=total-swap)
            quantized = mode != "none" and isinstance(layer, nn.Linear) and eligible(name, layer)
            if isinstance(layer, nn.Linear) and (quantized or stream):
                backend = kernels.replace(layer, mode, granularity, stream) if quantized else None
                replacement = backend if backend is not None else FrozenLinear(
                    layer, mode if quantized else "none", granularity, device, stream)
                setattr(parent, key, replacement)
            else:
                apply(layer,name+".")
        parent._apply(lambda t:t.to(device), recurse=False)

    apply(model)
    model.stelaxis_quantization = tuple(sorted(kernels.used))
    if swap and torch.device(device).type == "cuda":
        # While block i runs, copy only i+1 to a second stream. Hooks run again under recomputation.
        transfer = torch.cuda.Stream(device=device)
        def preload(following):
            def start(_module, _args):
                for child in following.modules():
                    if isinstance(child, FrozenLinear):
                        child.prefetch(transfer)
            return start
        for index in range(max(1, total - swap), total):
            blocks[index - 1].register_forward_pre_hook(preload(blocks[index]))
    return model


def _transfer(item, device):
    if isinstance(item,torch.Tensor):
        return item.to(device)
    if isinstance(item,dict):
        return {k:_transfer(v,device) for k,v in item.items()}
    if isinstance(item,(tuple,list)):
        return type(item)(_transfer(v,device) for v in item)
    return item


def _chunks(params, limit):
    chunk, size = [], 0
    for param in params:
        if param.grad is None:
            continue
        if chunk and size + param.numel() > limit:
            yield chunk
            chunk, size = [], 0
        chunk.append(param)
        size += param.numel()
    if chunk:
        yield chunk


def step_offloaded(optimizer, limit=4 * 1024**2):
    """Stream independent moments, retaining the original group objects for the scheduler."""
    groups = optimizer.param_groups
    try:
        for group in groups:
            for chunk in _chunks(group["params"], limit):
                optimizer.param_groups = [{**group, "params": chunk}]
                try:
                    for param in chunk:
                        state = optimizer.state.get(param)
                        if state:
                            for key in state:
                                if key != "step":
                                    state[key] = _transfer(state[key], param.device)
                    optimizer.step()
                finally:
                    for param in chunk:
                        state = optimizer.state.get(param)
                        if state:
                            for key in state:
                                state[key] = _transfer(state[key], "cpu")
    finally:
        optimizer.param_groups = groups


def device_metrics(job):
    """Utilization is optional. Never substitute a zero for an unavailable driver sample."""
    if job.device.type != "cuda":
        return {}
    result = {"vramUsedGb": torch.cuda.memory_allocated(job.device) / 2**30}
    now = time.monotonic()
    if now >= getattr(job, "_next_util_check", 0.0):
        job._next_util_check = now + 1.
        try:
            measured = torch.cuda.utilization(job.device)
        except Exception:
            # NVML need not be installed on every CUDA training host.
            job._next_util_check = now + 60.
        else:
            if type(measured) in (float, int) and 0 <= measured <= 100:
                result["gpuUtilPct"] = measured
    return result


@contextmanager
def attention(runtime):
    backend = runtime.get("attentionBackend", "sdpa")
    if backend=="sdpa":
        yield
        return
    if backend in ("xformers", "sage"):
        from .attention_processors import AttentionMode
        with AttentionMode(backend):
            yield
        return
    from torch.nn.attention import sdpa_kernel, SDPBackend
    builtin = {"math":SDPBackend.MATH, "flash":SDPBackend.FLASH_ATTENTION}
    if backend not in builtin:
        raise ValueError("this model requires an installed compatible attention processor")
    with sdpa_kernel(builtin[backend]):
        yield
