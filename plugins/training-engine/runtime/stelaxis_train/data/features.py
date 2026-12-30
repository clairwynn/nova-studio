"""Per-sample feature identity and bounded eager materialization for fixed transforms."""
from __future__ import annotations

from contextlib import contextmanager
import random
import torch
from torch.nn.utils.rnn import pad_sequence

from .index import digest
from . import stream
from .cache import dynamic_image, dynamic_caption


def _image_key(item, spec, flip):
    return digest([item.image_hash, item.size, bool(spec.get("alphaMask")), flip, "centre-rgba-v2"])


def _trim_text(cond, index):
    data = {"embeds": cond.embeds[index]}
    if cond.mask is not None:
        data["mask"] = cond.mask[index]
    return data


def combine_text(rows):
    from ..model_packs.conditioning import TextCond
    lengths = [len(r["embeds"]) for r in rows]
    mask = None
    if any("mask" in r for r in rows) or len(set(lengths)) > 1:
        mask = pad_sequence([r.get("mask", torch.ones(n, dtype=torch.bool))
                             for n, r in zip(lengths, rows)], batch_first=True)
    return TextCond(pad_sequence([r["embeds"] for r in rows], batch_first=True), mask)


@contextmanager
def encoder_on_device(module, components):
    """Keep an offloaded frozen encoder usable for explicit preview requests and cache misses."""
    original = next(module.parameters(), None)
    before = original.device if original is not None else components.device
    move = before != components.device
    if move:
        module.to(components.device)
    try:
        yield
    finally:
        if move:
            module.to(before)


class FeatureReader:
    def __init__(self, cfg, pack, components):
        self.pack = pack
        self.modules = components
        self.cache = components.cache
        self.latents = cfg.get("caching", {}).get("cacheLatents", True)
        self.text = cfg.get("caching", {}).get("cacheTextEmbeddings", False)
        self.cfg = cfg

    def cached_image(self, item, spec, flip):
        key = _image_key(item, spec, flip)
        return key, self.cache.get("latents", key)

    def image(self, item, spec, flip):
        from types import SimpleNamespace
        key = _image_key(item, spec, flip)

        def encode():
            pixels, mask, _ = stream._pixels(item, spec, random.Random(0), fixed_flip=flip)
            with encoder_on_device(self.modules.vae, self.modules):
                z = self.pack.encode_latents(SimpleNamespace(pixels=pixels.unsqueeze(0)), self.modules)
            reduced = torch.nn.functional.interpolate(mask[None], size=z.shape[-2:], mode="area")
            return {"z": z[0], "mask": reduced[0]}
        return key, self.cache.get("latents", key, encode)

    @torch.no_grad()
    def uncached_image(self, pixels, mask):
        from types import SimpleNamespace
        with encoder_on_device(self.modules.vae, self.modules):
            z = self.pack.encode_latents(SimpleNamespace(pixels=pixels.unsqueeze(0)), self.modules)
        reduced = torch.nn.functional.interpolate(mask[None], size=z.shape[-2:], mode="area")
        return z[0].detach().cpu(), reduced[0]

    @torch.no_grad()
    def caption(self, caption, spec=None):
        def encode():
            with encoder_on_device(self.modules.trainable.text_encoder, self.modules):
                return _trim_text(self.pack.encode_text([caption], self.modules), 0)
        if spec and dynamic_caption(spec):
            return {k: v.detach().cpu() for k, v in encode().items()}
        return self.cache.get("text", caption, encode)

    @torch.no_grad()
    def warm(self, batches, *, stop=None):
        if not self.cache:
            return
        # A RAM-only prepass stops at the first eviction. Later misses reload on demand.
        for kind, enabled in (("latents", self.latents), ("text", self.text)):
            disk = self.cache.disk_enabled(kind)
            if not enabled or not (disk or self.cache.limit):
                continue
            before = self.cache.evictions
            online = False
            seen = set()
            for item in batches.items:
                if stop and stop():
                    raise InterruptedError("feature preparation interrupted")
                spec = self.cfg["datasets"][item.group]
                if dynamic_image(spec) if kind == "latents" else dynamic_caption(spec):
                    online = True
                    continue
                if kind == "latents":
                    for flip in ([False, True] if spec.get("flipAug") else [False]):
                        key = _image_key(item, spec, flip)
                        if key not in seen:
                            self.image(item, spec, flip)
                            seen.add(key)
                else:
                    caption = stream._caption(item.caption, spec, self.cfg.get("triggerWord", ""), random.Random(0))
                    if caption not in seen:
                        self.caption(caption)
                        seen.add(caption)
                if not disk and self.cache.evictions != before:
                    online = True
                    break
            if self.modules.device.type == "cuda" and not online and seen:
                module = self.modules.vae if kind == "latents" else self.modules.trainable.text_encoder
                if not any(p.requires_grad for p in module.parameters()):
                    module.to("cpu")
                    torch.cuda.empty_cache()
