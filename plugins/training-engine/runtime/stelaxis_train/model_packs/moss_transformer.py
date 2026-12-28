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

    def grid(self, h: int, w: int, n: int, device):
        # Image sites are centred, text sites advance along the sequence axis.
        axes = torch.zeros((4, h * w + n), device=device)
        sites = slice(0, h * w)
        axes[1, sites] = n
        axes[1, h * w:] = torch.arange(n, device=device)
        axes[2, sites] = torch.arange(h, device=device).repeat_interleave(w) - (h - 1) * .5
        axes[3, sites] = torch.arange(w, device=device).repeat(h) - (w - 1) * .5
        angles = torch.outer(axes.T.reshape(-1), self.make_bands(device)).view(h * w + n, -1)
        return torch.polar(torch.ones_like(angles), angles)


def _rotate(value, positions):
    # Real and imaginary parts occupy separate halves of a head.
    left, right = value.float().chunk(2, dim=-1)
    phased = torch.complex(left, right) * positions
    return torch.cat([phased.real, phased.imag], dim=-1).to(value.dtype)


class AttentionLayer(nn.Module):
    def __init__(self, width, heads):
        super().__init__()
        self.heads = heads
        self.norm1 = nn.RMSNorm(width, eps=1e-6)
        self.norm2 = nn.RMSNorm(width, eps=1e-6)
        self.q_norm = nn.RMSNorm(width // heads, eps=1e-6)
        self.k_norm = nn.RMSNorm(width // heads, eps=1e-6)

    def mix(self, q, k, v, phases):
        def heads(tensor):
            return tensor.reshape(*tensor.shape[:2], self.heads, -1).transpose(1, 2)
        query = _rotate(self.q_norm(heads(q)), phases)
        key = _rotate(self.k_norm(heads(k)), phases)
        mixed = F.scaled_dot_product_attention(query.to(v.dtype), key.to(v.dtype), heads(v))
        return mixed.transpose(1, 2).reshape_as(v)


class CaptionLayer(AttentionLayer):
    def __init__(self, width, heads, inner):
        super().__init__(width, heads)
        self.qkv = nn.Linear(width, 3 * width)
        self.proj = nn.Linear(width, width)
        self.ffn_up = nn.Linear(width, inner)
        self.ffn_gate = nn.Linear(width, inner)
        self.ffn_down = nn.Linear(inner, width)

    def forward(self, inputs, phases):
        tiles = self.qkv(self.norm1(inputs)).tensor_split(3, -1)
        features = inputs + self.proj(self.mix(*tiles, phases))
        unit = self.norm2(features)
        return features + self.ffn_down(_gated(self.ffn_up(unit), self.ffn_gate(unit)))


class JointLayer(AttentionLayer):
    def __init__(self, width, heads, inner):
        super().__init__(width, heads)
        self.proj = nn.ModuleDict({k: nn.Linear(width, width, bias=False) for k in "qkvo"})
        self.proj["ffn_up_gate"] = nn.Linear(width, 2 * inner, bias=False)
        self.proj["ffn_down"] = nn.Linear(inner, width, bias=False)

    def forward(self, state, phases, params):
        shift, scale, residual, ff_shift, ff_scale, ff_residual = params.chunk(6, 1)
        unit = torch.addcmul(shift, self.norm1(state), scale + 1)
        mixed = self.mix(*(self.proj[key](unit) for key in "qkv"), phases)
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

    def _time(self, values, n, device):
        steps = torch.as_tensor(values, device=device, dtype=torch.float64).reshape(-1).expand(n)
        count = self.freq_dim // 2
        inverse = torch.arange(count, device=device, dtype=torch.float64).mul_(-math.log(10000.) / count).exp_()
        angles = steps[:, None] * inverse
        basis = torch.cat((torch.cos(angles), torch.sin(angles)), dim=1)
        return self.time_embedding(basis.to(self.time_embedding[0].weight.dtype))

    def forward(self, hidden_states, timestep, encoder_hidden_states, encoder_attention_mask=None, *,
                return_dict=False, skip_layers=()):
        if hidden_states.ndim != 4 or hidden_states.size(1) != self.channel_count:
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
        output = []
        for row in range(count):
            caption = encoder_hidden_states[row][valid[row].bool()]
            if not len(caption):
                raise ValueError("empty MOSS text conditioning")
            phases = self.rope.grid(height, width, len(caption), images.device)
            words = self.text_embedder.proj(caption[None].to(images.dtype))
            for refine in self.text_embedder.blocks:
                words = refine(words, phases[-len(caption):])
            state = torch.cat((images[row:row+1], words), dim=1)
            for index, layer in enumerate(self.layers):
                if index in skip:
                    continue
                if torch.is_grad_enabled() and self.gradient_checkpointing:
                    state = checkpoint(layer, state, phases, modulation[row:row+1], use_reentrant=False)
                else:
                    state = layer(state, phases, modulation[row:row+1])
            image = self.final_norm_video(state[:, :height*width])
            output.append(image * (1 + scales[row]) + biases[row])
        predicted = self.final_linear_video(torch.cat(output)).transpose(1, 2).reshape(count, channels, height, width)
        return {"sample": predicted} if return_dict else (predicted,)
