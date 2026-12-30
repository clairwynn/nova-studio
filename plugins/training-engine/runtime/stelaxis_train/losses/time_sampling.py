"""Per-batch diffusion times. Packs can pass their own geometry and shifted density."""
from __future__ import annotations

import math
import warnings
from dataclasses import dataclass, replace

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


_STATIC_SHIFT = 3.1582
_PROFILE_KEYS = {
    "tokens": "tokens", "baseTokens": "base_tokens", "maxTokens": "max_tokens",
    "baseShift": "base_shift", "maxShift": "max_shift", "density": "density",
    "logSigmaMean": "log_sigma_mean", "logSigmaStd": "log_sigma_std",
    "logitLimit": "logit_limit", "logitBlend": "logit_blend",
}


def resolve_time_profile(cfg: dict, profile: TimeProfile | None = None) -> TimeProfile:
    raw = cfg.get("timeProfile")
    result = profile or TimeProfile()
    if raw is not None:
        if not isinstance(raw, dict) or set(raw) - _PROFILE_KEYS.keys():
            raise ValueError("unsupported timeProfile field")
        result = replace(result, **{_PROFILE_KEYS[key]: value for key, value in raw.items()})
    if result.tokens is not None:
        positive_int(result.tokens, "timeProfile.tokens")
    low = positive_int(result.base_tokens, "timeProfile.baseTokens")
    high = positive_int(result.max_tokens, "timeProfile.maxTokens")
    if high <= low:
        raise ValueError("invalid token anchor interval")
    for value in (result.base_shift, result.max_shift, result.log_sigma_mean):
        if type(value) not in (int, float) or not math.isfinite(value) or abs(value) > 60:
            raise ValueError("timeProfile shift or mean outside supported numerical range")
    number(result.log_sigma_std, "timeProfile.logSigmaStd")
    number(result.logit_limit, "timeProfile.logitLimit")
    probability(result.logit_blend, "timeProfile.logitBlend")
    if result.density is not None:
        values = result.density
        if not isinstance(values, (tuple, list)) or not 1 <= len(values) <= 16384:
            raise ValueError("invalid timestep density")
        samples = tuple(number(value, "timeProfile.density", zero=True) for value in values)
        largest = max(samples)
        if largest <= 0:
            raise ValueError("invalid timestep density")
        result = replace(result, density=tuple(value / largest for value in samples))
    return result


def sampling_strategy(cfg: dict) -> str:
    sampling = cfg.get("timestepSampling", "uniform")
    scheme = cfg.get("weightingScheme", "none")
    if scheme not in ("logit_normal", "mode"):
        return sampling
    required = "sigmoid" if scheme == "logit_normal" else "mode"
    if sampling not in ("uniform", required):
        raise ValueError("conflicting time distributions")
    if sampling == "uniform" and "timestepSampling" in cfg:
        warnings.warn(
            f"weightingScheme={scheme} requires timestepSampling={required}; using the legacy uniform alias",
            RuntimeWarning, stacklevel=3,
        )
    return required


def _shift(fraction: torch.Tensor, scale: float) -> torch.Tensor:
    if not 1e-30 <= scale <= 1e30:
        raise ValueError("flow shift outside supported numerical range")
    return fraction / (fraction + (1 - fraction) / scale)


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
    profile = resolve_time_profile(cfg, profile)
    sampling = sampling_strategy(cfg)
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
        return _shift(uniform, number(cfg.get("discreteFlowShift", _STATIC_SHIFT), "discreteFlowShift"))
    if sampling == "flux_shift":
        factor = number(cfg.get("discreteFlowShift", _STATIC_SHIFT), "discreteFlowShift") / _STATIC_SHIFT
        return _shift(uniform, _resolution_shift(clean, profile) * factor)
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
