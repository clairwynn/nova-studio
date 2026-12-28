"""Model-independent diffusion targets and per-example reduction in float32."""
from __future__ import annotations

import math
from dataclasses import dataclass

import torch
from torch.nn import functional as F

from ..training_options import number, positive_int
from .time_sampling import TimeProfile, sample_times


@dataclass(frozen=True)
class NoisyBatch:
    inputs: torch.Tensor
    timesteps: torch.Tensor
    target: torch.Tensor
    snr: torch.Tensor
    sigma: torch.Tensor


def _expanded(vector: torch.Tensor, latents: torch.Tensor) -> torch.Tensor:
    return vector.reshape(-1, *([1] * (latents.ndim - 1)))


def _random_noise(clean: torch.Tensor, cfg: dict, generator) -> torch.Tensor:
    def rand(shape):
        return torch.randn(shape, dtype=torch.float32, device=clean.device, generator=generator)
    noise = rand(clean.shape)
    offset = cfg.get("noiseOffset", 0)
    if type(offset) not in (int, float) or not math.isfinite(offset):
        raise ValueError("invalid noiseOffset")
    if offset:
        noise += offset * rand((*clean.shape[:2], *([1] * (clean.ndim - 2))))
    n = positive_int(cfg.get("multiresNoiseIterations", 0), "multiresNoiseIterations", 0)
    if n:
        if clean.ndim != 4 or n > 16:
            raise ValueError("multiresolution noise requires BCHW latents and at most 16 levels")
        discount = number(cfg.get("multiresNoiseDiscount", 0.3), "multiresNoiseDiscount", zero=True)
        h, w = clean.shape[2:]
        for i in range(1, n + 1):
            shape = (*clean.shape[:2], max(h >> i, 1), max(w >> i, 1))
            noise += F.interpolate(rand(shape), (h, w), mode="bilinear", align_corners=False) * discount ** i
        noise /= noise.flatten(1).std(dim=1, correction=0).clamp_min(1e-6)[:, None, None, None]
    return noise


def add_noise(clean: torch.Tensor, cfg: dict, *, noise: torch.Tensor | None = None,
              timesteps: torch.Tensor | None = None, generator=None,
              alphas_cumprod: torch.Tensor | None = None,
              time_profile: TimeProfile | None = None) -> NoisyBatch:
    """Use normalized time in [0, 1]. DDPM returns integer indices to the model."""
    if not clean.is_floating_point() or clean.ndim < 2 or not clean.shape[0]:
        raise ValueError("expected non-empty floating point latents")
    device = clean.device
    eps = _random_noise(clean, cfg, generator) if noise is None else noise.to(device=device, dtype=torch.float32)
    if eps.shape != clean.shape:
        raise ValueError("noise shape differs from latents")
    t = (sample_times(clean, cfg, generator, time_profile) if timesteps is None
         else timesteps.to(device=device, dtype=torch.float32))
    if t.shape != (len(clean),) or not bool(((t >= 0) & (t <= 1)).all()):
        raise ValueError("timesteps must be per-example values in [0, 1]")
    gamma = number(cfg.get("ipNoiseGamma", 0), "ipNoiseGamma", zero=True)
    perturbed = eps
    if gamma:
        perturbed = eps + gamma * torch.randn(eps.shape, generator=generator, device=device)
    clean32 = clean.float()
    kind = cfg.get("noiseScheduler", "flowmatch")
    if kind == "flowmatch":
        if cfg.get("zeroTerminalSnr") or cfg.get("vParameterization"):
            raise ValueError("DDPM target options cannot be mixed with flow matching")
        a, sigma = 1 - t, t
        target = eps - clean32
    elif kind == "ddpm":
        if alphas_cumprod is None:
            betas = torch.linspace(0.00085 ** 0.5, 0.012 ** 0.5, 1000, device=device).square()
            alphas_cumprod = (1 - betas).cumprod(0)
        values = alphas_cumprod.to(device=device, dtype=torch.float32)
        if (values.ndim != 1 or len(values) < 2 or not bool(((values >= 0) & (values <= 1)).all())
                or not bool((values[1:] <= values[:-1]).all())):
            raise ValueError("invalid cumulative alpha schedule")
        sq = values.sqrt()
        if cfg.get("zeroTerminalSnr"):
            if not bool(sq[0] > sq[-1]):
                raise ValueError("a constant schedule cannot be rescaled")
            sq = (sq - sq[-1]) * sq[0] / (sq[0] - sq[-1])
        t = (t * len(sq)).long().clamp_max(len(sq) - 1)
        a = sq[t]
        sigma = (1 - a.square()).clamp_min(0).sqrt()
        v = _expanded(a, clean) * eps - _expanded(sigma, clean) * clean32
        target = v if cfg.get("vParameterization") else eps
    else:
        raise ValueError("unsupported diffusion noise schedule")
    noisy = _expanded(a, clean) * clean32 + _expanded(sigma, clean) * perturbed
    snr = (a / sigma.clamp_min(1e-6)).square()
    return NoisyBatch(noisy.to(clean.dtype), t, target, snr, sigma)


def prediction_loss(prediction: torch.Tensor, batch: NoisyBatch, cfg: dict, *,
                    weights: torch.Tensor | None = None, mask: torch.Tensor | None = None) -> torch.Tensor:
    if prediction.shape != batch.target.shape:
        raise ValueError("prediction and target shapes differ")
    delta = prediction.float() - batch.target.float()
    kind = cfg.get("lossType", "l2")
    if kind in ("l2", "l1"):
        error = delta.square() if kind == "l2" else delta.abs()
    elif kind in ("huber", "smooth_l1"):
        base = number(cfg.get("huberC", 0.1), "huberC")
        schedule = cfg.get("huberSchedule", "snr")
        if schedule == "snr":
            values = 1 - (1 - base) * (batch.snr / (1 + batch.snr)).sqrt()
        elif schedule == "exponential":
            values = torch.exp(math.log(base) * (1 - batch.sigma))
        elif schedule == "constant":
            values = torch.full_like(batch.sigma, base)
        else:
            raise ValueError("unsupported Huber schedule")
        beta = _expanded(values.clamp_min(1e-7), prediction)
        error = torch.where(delta.abs() < beta, delta.square() * 0.5 / beta, delta.abs() - 0.5 * beta)
        if kind == "huber":
            error = error * beta
    else:
        raise ValueError("unsupported loss type")
    if mask is not None:
        if mask.ndim == error.ndim - 1:
            mask = mask.unsqueeze(1)
        if mask.shape[0] != len(error):
            raise ValueError("expected one mask per example")
        area = mask.to(error).expand_as(error)
        if not bool(((area >= 0) & (area <= 1)).all()):
            raise ValueError("mask values must be in [0,1]")
        denominator = area.flatten(1).sum(1)
        if not bool((denominator > 0).all()):
            raise ValueError("empty loss mask")
        per_sample = (error * area).flatten(1).sum(1) / denominator
    else:
        per_sample = error.flatten(1).mean(1)
    snr = batch.snr.clamp_min(1e-8)
    denom = 1 + snr if cfg.get("vParameterization") else snr
    if cfg.get("minSnrGamma") is not None:
        gamma = number(cfg["minSnrGamma"], "minSnrGamma")
        per_sample = per_sample * snr.clamp(max=gamma) / denom
    if cfg.get("debiasedEstimation"):
        denominator = denom if cfg.get("vParameterization") else denom.clamp(min=1e-5, max=1e3).sqrt()
        per_sample = per_sample / denominator
    if cfg.get("scaleVPredLoss"):
        if not cfg.get("vParameterization"):
            raise ValueError("v-prediction scaling requires a v-prediction target")
        if cfg.get("minSnrGamma") is not None or cfg.get("debiasedEstimation"):
            raise ValueError("v-prediction scaling cannot silently combine with SNR or debiasing")
        per_sample = per_sample * (snr + 1) / snr.clamp_min(1e-3)
    weighting = cfg.get("weightingScheme", "none")
    if weighting == "sigma_sqrt":
        per_sample = per_sample * batch.sigma.clamp_min(1e-4).pow(-2)
    elif weighting == "cosmap":
        per_sample = per_sample * (2 / math.pi) / (1 - 2 * batch.sigma + 2 * batch.sigma.square())
    elif weighting not in ("none", "mode", "logit_normal"):
        raise ValueError("unsupported weighting scheme")
    if weights is not None:
        if weights.shape != per_sample.shape or not bool(torch.isfinite(weights).all() & (weights >= 0).all()):
            raise ValueError("expected one nonnegative finite weight per sample")
        per_sample = per_sample * weights.to(per_sample)
    return per_sample.mean()
