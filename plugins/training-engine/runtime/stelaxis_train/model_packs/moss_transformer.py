"""PyTorch implementation of the MOSS Image tensor contract, with no remote Python imports.

Layout reference: https://huggingface.co/OpenMOSS-Team/MOSS-Image-Base/tree/main/transformer
The implementation uses the published tensor names so checkpoints can be bound strictly.
"""
from __future__ import annotations

import math
import torch
import torch.nn.functional as F
from torch import nn
from torch.utils.checkpoint import checkpoint


def _gated(a: torch.Tensor, b: torch.Tensor):
    return (a.div(25).tanh() * 25) * (b.div(4).tanh() * b.sigmoid() * 4)


class Positions(nn.Module):
    def __init__(self, head_width: int, base: float):
        super().__init__()
        self.count = head_width // 8
        self.theta = base
        self.register_buffer("bands", self.make_bands("cpu"))

    def make_bands(self, device):
        index = torch.arange(self.count, dtype=torch.float32, device=device)
        return (index * (-math.log(self.theta) / self.count)).exp()

    def batch_grid(self, height, width, lengths, padded, device):
        # Image positions depend on each caption's own compacted token count.
        sites = height * width
        axes = torch.zeros((lengths.numel(), sites + padded, 4), dtype=torch.float32, device=device)
        x = torch.arange(width, device=device).repeat(height) - (width - 1) * .5
        y = torch.arange(height, device=device).repeat_interleave(width) - (height - 1) * .5
        axes[:, :sites, 1] = lengths[:, None]
        axes[:, sites:, 1] = torch.arange(padded, device=device)
        axes[:, :sites, 2] = y
        axes[:, :sites, 3] = x
        pairs = (axes.unsqueeze(-1) * self.make_bands(device)).flatten(-2)
        return torch.polar(torch.ones_like(pairs), pairs)

    def grid(self, h, w, n, device):
        lengths = torch.tensor([n], device=device)
        return self.batch_grid(h, w, lengths, n, device)[0]


def _rotate(value, positions):
    # Real and imaginary parts occupy separate halves of a head.
    left, right = value.float().chunk(2, dim=-1)
    phases = positions.unsqueeze(1) if positions.ndim == 3 else positions
    phased = torch.complex(left, right) * phases
    return torch.cat([phased.real, phased.imag], dim=-1).to(value.dtype)


class AttentionLayer(nn.Module):
    def __init__(self, width, heads):
        super().__init__()
        self.heads = heads
        self.norm1 = nn.RMSNorm(width, eps=1e-6)
        self.norm2 = nn.RMSNorm(width, eps=1e-6)
        self.q_norm = nn.RMSNorm(width // heads, eps=1e-6)
        self.k_norm = nn.RMSNorm(width // heads, eps=1e-6)

    def mix(self, q, k, v, phases, key_mask=None):
        def heads(tensor):
            return tensor.reshape(*tensor.shape[:2], self.heads, -1).transpose(1, 2)
        def normalized(tensor, module):
            return F.rms_norm(heads(tensor).float(), module.normalized_shape, module.weight.float(), module.eps)
        query = _rotate(normalized(q, self.q_norm), phases)
        key = _rotate(normalized(k, self.k_norm), phases)
        mask = None if key_mask is None else key_mask[:, None, None, :]
        mixed = F.scaled_dot_product_attention(query.to(v.dtype), key.to(v.dtype), heads(v), attn_mask=mask)
        return mixed.transpose(1, 2).reshape_as(v)


class CaptionLayer(AttentionLayer):
    def __init__(self, width, heads, inner):
        super().__init__(width, heads)
        self.qkv = nn.Linear(width, 3 * width)
        self.proj = nn.Linear(width, width)
        self.ffn_up = nn.Linear(width, inner)
        self.ffn_gate = nn.Linear(width, inner)
        self.ffn_down = nn.Linear(inner, width)

    def forward(self, inputs, phases, key_mask=None):
        tiles = self.qkv(self.norm1(inputs)).tensor_split(3, -1)
        features = inputs + self.proj(self.mix(*tiles, phases, key_mask))
        unit = self.norm2(features)
        return features + self.ffn_down(_gated(self.ffn_up(unit), self.ffn_gate(unit)))


class JointLayer(AttentionLayer):
    def __init__(self, width, heads, inner):
        super().__init__(width, heads)
        self.proj = nn.ModuleDict({k: nn.Linear(width, width, bias=False) for k in "qkvo"})
        self.proj["ffn_up_gate"] = nn.Linear(width, 2 * inner, bias=False)
        self.proj["ffn_down"] = nn.Linear(inner, width, bias=False)

    def forward(self, state, phases, params, key_mask=None):
        shift, scale, residual, ff_shift, ff_scale, ff_residual = params.chunk(6, 1)
        unit = torch.addcmul(shift, self.norm1(state), scale + 1)
        mixed = self.mix(*(self.proj[key](unit) for key in "qkv"), phases, key_mask)
        state = state + residual * self.proj["o"](mixed)
        unit = torch.addcmul(ff_shift, self.norm2(state), ff_scale + 1)
        full = self.proj["ffn_up_gate"](unit)
        return state + ff_residual * self.proj["ffn_down"](_gated(*full.chunk(2, -1)))


class MossBackbone(nn.Module):
    def __init__(self, *, dim=3072, ffn_dim=8192, freq_dim=256, latent_channels=128,
                 num_heads=24, num_layers=42, rope_base=10000., text_dim=4096):
        super().__init__()
        if dim % (8 * num_heads) or freq_dim % 2 or min(num_heads, num_layers, dim, freq_dim) <= 0:
            raise ValueError("incompatible MOSS attention or time widths")
        self.channel_count = latent_channels
        self.width = dim
        self.freq_dim = freq_dim
        self.video_embedder = nn.Linear(latent_channels, dim)
        self.text_embedder = nn.Module()
        self.text_embedder.proj = nn.Linear(text_dim, dim)
        self.text_embedder.blocks = nn.ModuleList(CaptionLayer(dim, num_heads, ffn_dim) for _ in range(2))
        self.rope = Positions(dim // num_heads, rope_base)
        self.time_embedding = nn.Sequential(nn.Linear(freq_dim, dim), nn.SiLU(), nn.Linear(dim, dim))
        self.shared_block_modulation = nn.Linear(dim, dim * 6)
        self.video_head_modulation = nn.Linear(dim, dim * 2)
        self.layers = nn.ModuleList(JointLayer(dim, num_heads, ffn_dim) for _ in range(num_layers))
        self.final_norm_video = nn.RMSNorm(dim, eps=1e-6)
        self.final_linear_video = nn.Linear(dim, latent_channels, bias=False)
        self.gradient_checkpointing = False

    def enable_gradient_checkpointing(self):
        self.gradient_checkpointing = True

    def keep_attention_norms_fp32(self):
        """Retain normalization parameters after assigning and casting the checkpoint."""
        for block in (*self.text_embedder.blocks, *self.layers):
            block.q_norm.float()
            block.k_norm.float()

    def _time(self, values, n, device):
        steps = torch.as_tensor(values, device=device, dtype=torch.float64).reshape(-1).expand(n)
        count = self.freq_dim // 2
        inverse = torch.arange(count, device=device, dtype=torch.float64).mul_(-math.log(10000.) / count).exp_()
        angles = steps[:, None] * inverse
        basis = torch.cat((torch.cos(angles), torch.sin(angles)), dim=1)
        return self.time_embedding(basis.to(self.time_embedding[0].weight.dtype))

    def forward(self, hidden_states, timestep, encoder_hidden_states, encoder_attention_mask=None, *,
                return_dict=False, skip_layers=()):
        if hidden_states.ndim != 4 or not hidden_states.size(0) or hidden_states.size(1) != self.channel_count:
            raise ValueError("expected 4D MOSS packed latents")
        count, channels, height, width = hidden_states.shape
        if encoder_hidden_states.ndim != 3 or len(encoder_hidden_states) != count:
            raise ValueError("invalid MOSS text batch")
        valid = encoder_attention_mask
        if valid is None:
            valid = torch.ones(encoder_hidden_states.shape[:2], device=hidden_states.device, dtype=torch.bool)
        if valid.shape != encoder_hidden_states.shape[:2] or not bool(((valid == 0) | (valid == 1)).all()):
            raise ValueError("invalid caption mask")
        skip = set(skip_layers or ())
        if any(type(ix) is not int or not 0 <= ix < len(self.layers) for ix in skip):
            raise ValueError("invalid MOSS block number")
        time = self._time(timestep, count, hidden_states.device)
        modulation = self.shared_block_modulation(time).reshape(count, 6, self.width)
        biases, scales = self.video_head_modulation(time).reshape(count, 2, self.width).unbind(1)
        images = self.video_embedder(hidden_states.flatten(2).transpose(1, 2).to(self.video_embedder.weight.dtype))
        valid = valid.to(device=images.device, dtype=torch.bool)
        lengths = valid.sum(1)
        if not bool((lengths > 0).all()):
            raise ValueError("empty MOSS text conditioning")
        count_text = int(lengths.max())
        order = (~valid).to(torch.int32).argsort(dim=1, stable=True)[:, :count_text]
        mask = torch.arange(count_text, device=images.device)[None] < lengths[:, None]
        ready = encoder_hidden_states.to(device=images.device, dtype=images.dtype)
        words = ready.gather(1, order.unsqueeze(-1).expand(-1, -1, ready.size(-1)))
        words = self.text_embedder.proj(words.masked_fill(~mask.unsqueeze(-1), 0))
        sites = height * width
        phases = self.rope.batch_grid(height, width, lengths, count_text, images.device)
        text_mask = None if bool(mask.all()) else mask
        for refine in self.text_embedder.blocks:
            words = refine(words, phases[:, sites:], text_mask)
        state = torch.cat((images, words), dim=1)
        joint_mask = None if text_mask is None else F.pad(text_mask, (sites, 0), value=True)
        for index, layer in enumerate(self.layers):
            if index in skip:
                continue
            if torch.is_grad_enabled() and self.gradient_checkpointing:
                state = checkpoint(layer, state, phases, modulation, joint_mask, use_reentrant=False)
            else:
                state = layer(state, phases, modulation, joint_mask)
        image = self.final_norm_video(state[:, :sites])
        output = image * (1 + scales[:, None]) + biases[:, None]
        predicted = self.final_linear_video(output).transpose(1, 2).reshape(count, channels, height, width)
        return {"sample": predicted} if return_dict else (predicted,)
