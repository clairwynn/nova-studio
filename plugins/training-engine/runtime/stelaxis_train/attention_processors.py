"""Scoped SDPA dispatch. No mutation of Torch's process-wide functions."""
from __future__ import annotations

from contextvars import ContextVar

import torch
from torch.nn import functional as F
from torch.overrides import TorchFunctionMode


_replaying = ContextVar("stelaxis_sdpa_replay", default=False)


class _Sage(torch.autograd.Function):
    """Quantized forward, straight-through gradient from the corresponding unquantized SDPA."""

    @staticmethod
    def forward(ctx, q, k, v, mask, causal, scale):
        from sageattention import sageattn
        ctx.save_for_backward(q, k, v, mask)
        ctx.options = causal, scale
        if mask is None:
            return sageattn(q, k, v, tensor_layout="HND", is_causal=causal, sm_scale=scale)
        from sageattention.core import sageattn_qk_int8_pv_fp16_triton
        bias = mask if mask.dtype == torch.bool else mask.to(q.dtype)
        return sageattn_qk_int8_pv_fp16_triton(q, k, v, tensor_layout="HND", attn_mask=bias, sm_scale=scale)

    @staticmethod
    def backward(ctx, upstream):
        q, k, v, mask = ctx.saved_tensors
        causal, scale = ctx.options
        token = _replaying.set(True)
        try:
            with torch.enable_grad():
                inputs = [t.detach().requires_grad_() for t in (q, k, v)]
                reference = F.scaled_dot_product_attention(*inputs, attn_mask=mask, is_causal=causal, scale=scale)
                gradient = torch.autograd.grad(reference, inputs, upstream)
            return *gradient, None, None, None
        finally:
            _replaying.reset(token)


def _efficient(q, k, v, mask, dropout, causal, scale):
    from xformers import ops
    bias = None
    if causal:
        bias = ops.LowerTriangularMask()
    elif mask is not None:
        shape = q.shape[:3] + (k.size(2),)
        if mask.dtype == torch.bool:
            mask = torch.zeros_like(mask, dtype=q.dtype).masked_fill_(~mask, -torch.inf)
        # Keep masks broadcast where possible. Some CUDA kernels require aligned row strides.
        bias = mask.to(q.dtype)
        if bias.size(-1) == k.size(2) and k.size(2) % 8:
            bias = F.pad(bias, (0, -k.size(2) % 8))[..., :k.size(2)]
        bias = bias.expand(shape)
    result = ops.memory_efficient_attention(q.transpose(1, 2), k.transpose(1, 2), v.transpose(1, 2),
                                            attn_bias=bias, p=dropout, scale=scale)
    return result.transpose(1, 2)


def dispatch(backend, query, key, value, attn_mask=None, dropout_p=0., is_causal=False,
             *, scale=None, enable_gqa=False):
    q, k, v = query, key, value
    if any(t.ndim != 4 for t in (q, k, v)) or k.size(1) != v.size(1):
        raise ValueError("attention backend requires batch, heads, length, channels")
    if q.size(1) != k.size(1):
        if not enable_gqa or q.size(1) % k.size(1):
            raise ValueError("invalid grouped attention heads")
        groups = q.size(1) // k.size(1)
        k, v = (t.repeat_interleave(groups, dim=1) for t in (k, v))
    if is_causal and attn_mask is not None:
        raise ValueError("do not combine causal and explicit masks")
    if backend == "xformers":
        return _efficient(q, k, v, attn_mask, dropout_p, is_causal, scale)
    if backend != "sage" or dropout_p or (is_causal and q.size(2) != k.size(2)):
        raise ValueError("Sage requires zero attention dropout and square causal attention")
    if attn_mask is not None and attn_mask.requires_grad:
        raise ValueError("Sage does not support learnable attention masks")
    return _Sage.apply(q, k, v, attn_mask, is_causal, scale)


class AttentionMode(TorchFunctionMode):
    def __init__(self, backend):
        super().__init__()
        self.backend = backend

    def __torch_function__(self, func, types, args=(), kwargs=None):
        if func is F.scaled_dot_product_attention and not _replaying.get():
            return dispatch(self.backend, *args, **(kwargs or {}))
        return func(*args, **(kwargs or {}))
