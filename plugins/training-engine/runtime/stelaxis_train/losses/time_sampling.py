"""Per-batch diffusion times. Packs can pass their own geometry and shifted density."""
from __future__ import annotations

import math
from dataclasses import dataclass

import torch

from ..training_options import number, positive_int, probability


@dataclass(frozen=True, slots=True)
class TimeProfile:
    """An explicit token count overrides BCHW two-by-two latent patchification."""
    tokens: int | None = None
    base_tokens: int = 256
    max_tokens: int = 4096
    base_shift: float = 0.5
    max_shift: float = 1.15
    density: tuple[float, ...] | None = None
    log_sigma_mean: float = -1.2
    log_sigma_std: float = 1.2
    logit_limit: float = 2.0
    logit_blend: float = 0.75


def _shift(fraction: torch.Tensor, scale: float) -> torch.Tensor:
    return scale * fraction / (1 + (scale - 1) * fraction)


def _resolution_shift(clean: torch.Tensor, profile: TimeProfile) -> float:
    count = profile.tokens
    if count is None:
        if clean.ndim == 3:
            count = clean.shape[1]
        elif clean.ndim in (4, 5):
            count = (clean.shape[-2] // 2) * (clean.shape[-1] // 2)
        else:
            raise ValueError("flux_shift requires latent geometry or token count")
    positive_int(count, "tokens")
    span = profile.max_tokens - profile.base_tokens
    if span <= 0:
        raise ValueError("invalid token anchor interval")
    mix = (count - profile.base_tokens) / span
    mu = profile.base_shift + mix * (profile.max_shift - profile.base_shift)
    if not math.isfinite(mu) or abs(mu) > 60:
        raise ValueError("resolution shift outside supported numerical range")
    return math.exp(mu)


def sample_times(clean: torch.Tensor, cfg: dict, generator=None, profile: TimeProfile | None = None) -> torch.Tensor:
    profile = profile or TimeProfile()
    sampling = cfg.get("timestepSampling", "uniform")
    scheme = cfg.get("weightingScheme", "none")
    if scheme in ("logit_normal", "mode"):
        requested = "sigmoid" if scheme == "logit_normal" else "mode"
        if sampling not in ("uniform", requested):
            raise ValueError("conflicting time distributions")
        sampling = requested
    opts = {"device": clean.device, "generator": generator, "dtype": torch.float32}
    size = clean.shape[0]
    if sampling == "sigmoid":
        return torch.randn(size, **opts).sigmoid()
    if sampling == "sigma":
        std = number(profile.log_sigma_std, "log_sigma_std")
        return (torch.randn(size, **opts) * std + profile.log_sigma_mean).sigmoid()
    if sampling == "linear":
        # One jittered sample per stratum, in random order.
        order = torch.randperm(size, device=clean.device, generator=generator)
        return (order + torch.rand(size, **opts)) / size
    uniform = torch.rand(size, **opts)
    if sampling == "uniform":
        return uniform
    if sampling == "shift":
        return _shift(uniform, number(cfg.get("discreteFlowShift", 3.1582), "discreteFlowShift"))
    if sampling == "flux_shift":
        return _shift(uniform, _resolution_shift(clean, profile))
    if sampling == "mode":
        return (1 - uniform - 1.29 * ((math.pi / 2 * uniform).cos().square() - 1 + uniform)).clamp(0, 1)
    if sampling == "lognorm_blend":
        p = probability(profile.logit_blend, "logit_blend")
        return torch.where(torch.rand(size, **opts) < p, torch.randn(size, **opts).sigmoid(), uniform)
    if sampling == "truncated_logit_normal":
        limit = number(profile.logit_limit, "logit_limit")
        bound = min(1.0 - 1e-6, math.erf(limit / math.sqrt(2)))
        return ((2 * uniform - 1).mul(bound).erfinv() * math.sqrt(2)).sigmoid()
    if sampling == "weighted":
        if profile.density is None:
            # Symmetric Beta(2, 2) density, represented by equal-width bins.
            centers = (torch.arange(1000, device=clean.device, dtype=torch.float32) + 0.5) / 1000
            probs = centers * (1 - centers)
        else:
            probs = torch.tensor(profile.density, dtype=torch.float32, device=clean.device)
        if (probs.ndim != 1 or not bool(torch.isfinite(probs).all()) or not bool((probs >= 0).all())
                or not bool(probs.sum() > 0)):
            raise ValueError("invalid timestep density")
        indices = torch.multinomial(probs, size, replacement=True, generator=generator)
        return (indices + uniform) / len(probs)
    raise ValueError("unsupported timestep sampling distribution")
