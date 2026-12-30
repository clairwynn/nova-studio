"""Shared training surface. Backbone calls, tokenization and signal conventions are family-specific."""
from __future__ import annotations

import abc
from dataclasses import dataclass
from pathlib import Path
from ..tensor_paths import native
from typing import Any
import torch
import torch.nn.functional as functional
from PIL import Image
from safetensors.torch import save_file
from torch import nn

from ..data.cache import TensorCache, check_caching
from ..data.index import digest
from ..data.stream import MediaBatch
from ..losses import add_noise, prediction_loss
from .conditioning import TextCond
from .latents import encode_image, decode_image


class TrainModules(nn.Module):
    def __init__(self, transformer, text_encoder, train_text=False):
        super().__init__()
        self.transformer = transformer
        self.text_encoder = text_encoder
        self.train_text = train_text
        self.requires_grad_(False)

    def train(self, mode=True):
        super().train(mode)
        # Frozen encoders must not introduce dropout into the cache or the training targets.
        if not self.train_text:
            self.text_encoder.eval()
        return self


@dataclass
class Components:
    trainable: TrainModules
    tokenizer: Any
    vae: nn.Module
    options: dict
    conditioner: nn.Module | None = None
    t5_tokenizer: Any = None
    binding: str = ""
    cache: TensorCache | None = None
    compute_device: torch.device | None = None
    compute_dtype: torch.dtype | None = None

    @property
    def device(self):
        return self.compute_device or next(self.trainable.transformer.parameters()).device

    @property
    def dtype(self):
        return self.compute_dtype or next(self.trainable.transformer.parameters()).dtype


class BaseModelPack(abc.ABC):
    pack_id: str
    modality = "image"
    channels = 16
    downsample = 8
    default_length = 512
    cfg_origin = "negative"

    def load_components(self, asset_paths: dict[str, str], cfg: dict, *, decision=None, device="cpu"):
        from .loading import load_components
        return load_components(self, asset_paths, cfg, decision, device)

    def encode_latents(self, batch: MediaBatch, components: Components):
        mode = components.options.get("vaeLatentMode", "mode")
        return encode_image(components.vae, batch.pixels, self.pack_id, mode).to(components.device)

    @abc.abstractmethod
    def encode_text(self, captions: list[str], components: Components) -> TextCond: ...

    @abc.abstractmethod
    def predict(self, latents, times, cond: TextCond, modules: Components) -> torch.Tensor: ...

    @abc.abstractmethod
    def eligible(self, name: str) -> bool: ...

    def target_linear_modules(self, components: Components, *, include_convolutions=False):
        target = []
        for name, layer in components.trainable.named_modules():
            if (include_convolutions and name.startswith("transformer.") and isinstance(layer, nn.Conv2d)
                    and layer.groups == 1):
                target.append(name)
                continue
            if not isinstance(layer, nn.Linear):
                continue
            if name.startswith("transformer.") and self.eligible(name[len("transformer."):]):
                target.append(name)
            if components.trainable.train_text and name.startswith("text_encoder."):
                if ".visual." in name or ".vision_" in name or ".lm_head" in name:
                    continue
                if name.endswith((".q_proj", ".k_proj", ".v_proj", ".o_proj", ".gate_proj", ".up_proj",
                                  ".down_proj", ".in_proj_qkv", ".out_proj")):
                    target.append(name)
        if not any(t.startswith("transformer.") for t in target):
            raise ValueError(f"{self.pack_id}: no compatible target modules")
        if components.trainable.train_text and not any(t.startswith("text_encoder.") for t in target):
            raise ValueError("selected text encoder has no compatible target modules")
        return target

    def compute_loss(self, latents, cond, batch, components, cfg):
        options = cfg.get("diffusion", {})
        if options.get("noiseScheduler", "flowmatch") != "flowmatch":
            raise ValueError("these image packs require a flow-matching objective")
        noisy = add_noise(latents.float(), options, time_profile=getattr(self, "time_profile", None))
        prediction = self.predict(noisy.inputs.to(components.dtype), noisy.timesteps,
                                  cond.to(components.device, components.dtype), components)
        mask = functional.interpolate(batch.masks.float(), size=latents.shape[2:], mode="area")
        scale = options.get("regLossWeight", 1.)
        weights = batch.weights
        if scale != 1:
            weights = weights * torch.where(batch.is_reg.to(weights.device), scale, 1.)
        return prediction_loss(prediction, noisy, options, weights=weights, mask=mask)

    def batch_loss(self, model, batch, cfg, *, components):
        if model is not components.trainable:
            raise ValueError("the model to optimize is not bound to these assets")
        options = cfg.get("caching", {})
        cache = components.cache
        if getattr(batch, "cached_latents", None) is not None:
            latents = batch.cached_latents.to(components.device, non_blocking=True)
        elif cache is not None and options.get("cacheLatents", True):
            from dataclasses import replace
            def encode(i):
                return {"z": self.encode_latents(replace(batch, pixels=batch.pixels[i:i+1]), components)[0]}
            latents = torch.stack([cache.get("latents", identity, lambda: encode(i))["z"]
                                   for i, identity in enumerate(batch.image_ids)]).to(components.device)
        else:
            latents = self.encode_latents(batch, components)
        if getattr(batch, "cached_text", None) is not None:
            cond = TextCond(**batch.cached_text)
        elif cache is not None and options.get("cacheTextEmbeddings"):
            from ..data.features import combine_text, _trim_text
            rows = [cache.get("text", caption, lambda: _trim_text(self.encode_text([caption], components), 0))
                    for caption in batch.captions]
            cond = combine_text(rows)
        else:
            cond = self.encode_text(batch.captions, components)
        return self.compute_loss(latents, cond, batch, components, cfg)

    def configure_cache(self, cfg: dict, components: Components, run_dir: Path):
        check_caching(cfg)
        opts = cfg.get("caching", {})
        if not (opts.get("cacheLatents", True) or opts.get("cacheTextEmbeddings")):
            return
        if not components.binding:
            raise ValueError("cache requires a model binding")
        if opts.get("cacheLatents", True) and components.options.get("vaeLatentMode") == "sample":
            raise ValueError("stochastic posterior sampling cannot use the deterministic cache")
        root = None
        disk_kinds = set()
        if opts.get("cacheLatents", True) and opts.get("cacheLatentsToDisk", True):
            disk_kinds.add("latents")
        if opts.get("cacheTextEmbeddings") and opts.get("cacheTextEmbeddingsToDisk", False):
            disk_kinds.add("text")
        if disk_kinds:
            root = Path(opts.get("cacheDirOverride") or run_dir / "cache")
            from ..parallel import active, rank
            if active():
                root = root / ("worker-" + str(rank()))
            if not root.is_absolute():
                raise ValueError("expected an absolute training cache directory")
        runtime = cfg.get("runtime", {})
        namespace = digest([self.pack_id, components.binding, components.options, str(components.dtype),
                            runtime.get("quantizeMode"), runtime.get("quantizeGranularity"),
                            runtime.get("quantizeTextEncoder"), runtime.get("quantizeBackend"),
                            getattr(components.trainable.text_encoder, "stelaxis_quantization", ())])
        components.cache = TensorCache(namespace, root, opts.get("ramCacheMb", 512) * 1024**2, disk_kinds=disk_kinds)

    def save_adapter(self, state, path, cfg):
        if not state or not all(torch.isfinite(t.float()).all() for t in state.values()):
            raise ValueError("invalid network tensors")
        precision = cfg.get("runtime", {}).get("savePrecision", "fp32")
        dt = {"fp16": torch.float16, "fp32": torch.float32, "bf16": torch.bfloat16, "fp8": torch.float8_e4m3fn}[precision]
        data = {key: tensor.detach().to(device="cpu", dtype=dt).contiguous() for key, tensor in state.items()}
        if not all(torch.isfinite(t.float()).all() for t in data.values()):
            raise ValueError("nonfinite values at export precision")
        save_file(data, native(path), metadata={"stelaxis_family": self.pack_id, "format": "pt"})

    def time_grid(self, count, device):
        return torch.linspace(1., 0., count + 1, device=device)

    @torch.no_grad()
    def generate_sample(self, prompt, components: Components, sample_cfg: dict):
        from ..data.features import encoder_on_device
        with encoder_on_device(components.trainable.text_encoder, components), encoder_on_device(components.vae, components):
            return self._sample(prompt, components, sample_cfg)

    def _sample(self, prompt, components: Components, sample_cfg: dict):
        scale = float(sample_cfg.get("guidanceScale", 4.0))
        h, w = (int(sample_cfg.get(k, 1024)) for k in ("height", "width"))
        steps = int(sample_cfg.get("steps", 20))
        if any(x < 64 or x % 16 or x > 8192 for x in (h, w)) or not 1 <= steps <= 1000:
            raise ValueError("invalid sample geometry or step count")
        sampler = sample_cfg.get("sampler", "euler")
        if sampler not in ("euler", "flowmatch", "flowmatch_euler"):
            raise ValueError("this pack currently samples with Euler or FlowMatch Heun integration")
        device, dtype = components.device, components.dtype
        seed = sample_cfg.get("seed")
        gen = torch.Generator(device=device)
        gen.seed() if seed is None else gen.manual_seed(seed)
        z = torch.randn(1, self.channels, h//self.downsample, w//self.downsample,
                        device=device, generator=gen, dtype=torch.float32)
        positive = self.encode_text([prompt], components).to(device, dtype)
        reference = 0.0 if self.cfg_origin == "positive" else 1.0
        negative = (self.encode_text([sample_cfg.get("negativePrompt", "")], components).to(device, dtype)
                    if scale != reference else None)

        def velocity_at(state, t):
            data = state.to(dtype)
            vel = self.predict(data, t.view(1), positive, components).float()
            if negative is not None:
                other = self.predict(data, t.view(1), negative, components).float()
                vel = vel + (scale - reference) * (vel - other)
            return vel

        timeline = self.time_grid(steps, device)
        for current, following in zip(timeline[:-1], timeline[1:]):
            dt = following - current
            velocity = velocity_at(z, current)
            if sampler == "flowmatch" and float(following) > 0.0:
                velocity = 0.5 * (velocity + velocity_at(z + dt * velocity, following))
            z = z + dt * velocity
        pixels = decode_image(components.vae, z, self.pack_id)
        rgb = (pixels[0].permute(1, 2, 0) * 127.5 + 127.5).round().byte().cpu().numpy()
        return Image.fromarray(rgb)
