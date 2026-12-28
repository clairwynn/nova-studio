"""Explicit 4D image interface for three different VAE layouts."""
from __future__ import annotations

import torch
from torch.nn import functional as F


def _stats(vae, latent, moss):
    if moss:
        mean = vae.bn.running_mean.float()
        std = (vae.bn.running_var.float() + float(vae.config.batch_norm_eps)).sqrt()
    else:
        mean = torch.as_tensor(vae.config.latents_mean, dtype=torch.float32)
        std = torch.as_tensor(vae.config.latents_std, dtype=torch.float32)
    if any(x.numel() != latent.size(1) or not torch.isfinite(x).all() for x in (mean, std)) or (std <= 0).any():
        raise ValueError("invalid VAE channel statistics")
    return (x.to(device=latent.device).view(1, -1, 1, 1) for x in (mean, std))


@torch.no_grad()
def encode_image(vae, pixel_values: torch.Tensor, family: str, mode="mode"):
    moss = family == "moss_image"
    if (pixel_values.ndim != 4 or pixel_values.size(1) != 3 or
            any(side < 16 or side % 16 for side in pixel_values.shape[-2:])):
        raise ValueError("expected RGB images aligned to a 16-pixel grid")
    if mode not in ("mode", "sample"):
        raise ValueError("invalid posterior sampling policy")
    reference = next(vae.parameters())
    pixels = pixel_values.to(reference)
    with torch.autocast(pixels.device.type, enabled=False):
        posterior = vae.encode(pixels if moss else pixels.unsqueeze(2)).latent_dist
        z = posterior.mode() if mode == "mode" else posterior.sample()
    if moss:
        if z.ndim != 4 or z.size(1) != 32:
            raise ValueError("MOSS requires a 32-channel FLUX.2 VAE")
        image = F.pixel_unshuffle(z, 2)
    else:
        if z.ndim != 5 or tuple(z.shape[1:3]) != (16, 1):
            raise ValueError("Anima/Krea 2 require single-frame 5D latents")
        image = z.squeeze(2)
    down = 16 if moss else 8
    if image.shape[-2:] != tuple(x // down for x in pixels.shape[-2:]):
        raise ValueError("incompatible VAE compression factor")
    mean, std = _stats(vae, image, moss)
    return (image.float() - mean) / std


@torch.no_grad()
def decode_image(vae, latents, family):
    moss = family == "moss_image"
    mean, std = _stats(vae, latents, moss)
    z = latents.float() * std + mean
    raw = F.pixel_shuffle(z, 2) if moss else z.unsqueeze(2)
    ref = next(vae.parameters())
    with torch.autocast(ref.device.type, enabled=False):
        pixels = vae.decode(raw.to(ref), return_dict=False)[0]
    if not moss:
        if pixels.ndim != 5 or pixels.size(2) != 1:
            raise ValueError("bad image frame count")
        pixels = pixels[:, :, 0]
    if pixels.ndim != 4 or pixels.size(1) != 3 or not torch.isfinite(pixels).all():
        raise ValueError("invalid decoded RGB image")
    return pixels.float().clamp(-1, 1)


def krea_sequence(features, text_len):
    if features.ndim != 4 or features.size(1) != 16 or any(x % 2 for x in features.shape[-2:]):
        raise ValueError("expected an even Krea latent grid")
    grid = F.pixel_unshuffle(features, 2)
    h, w = grid.shape[-2:]
    coords = torch.zeros((text_len + h*w, 3), dtype=torch.float32, device=features.device)
    coords[text_len:, 1] = torch.arange(h, device=features.device).repeat_interleave(w)
    coords[text_len:, 2] = torch.arange(w, device=features.device).repeat(h)
    return grid.flatten(2).transpose(1, 2), coords


def krea_image(tokens, h, w):
    if tokens.size(-1) != 64 or tokens.size(1) != (h//2)*(w//2):
        raise ValueError("unexpected Krea patch sequence")
    grid = tokens.transpose(1, 2).reshape(len(tokens), 64, h//2, w//2)
    return F.pixel_shuffle(grid, 2)
