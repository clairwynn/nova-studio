"""Reproducible batches across interruption, independent of global training RNG."""
from __future__ import annotations

import hashlib
import io
import math
import random
import secrets
from collections import defaultdict
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
from PIL import Image, ImageEnhance, ImageOps

from .cache import dynamic_image
from .index import Sample, build_index, digest, is_link, _integer


@dataclass
class MediaBatch:
    pixels: torch.Tensor
    captions: list[str]
    weights: torch.Tensor
    masks: torch.Tensor
    is_reg: torch.Tensor
    image_ids: list[str]
    group_ids: list[int]
    cached_latents: torch.Tensor | None = None
    cached_text: dict | None = None


def _caption(caption, spec, trigger, rng):
    if rng.random() < spec.get("captionDropout", 0):
        return ""
    tags = [tag.strip() for tag in caption.split(",") if tag.strip()]
    keep = spec.get("keepTokens", 0)
    prefix = tags[:keep]
    rest = [tag for tag in tags[keep:] if rng.random() >= spec.get("tokenDropout", 0)]
    if spec.get("shuffleTokens"):
        rng.shuffle(rest)
    if trigger and not spec.get("isReg"):
        if any("[trigger]" in word for word in prefix + rest):
            return ", ".join(prefix + rest).replace("[trigger]", trigger)
        if trigger not in prefix + rest:
            prefix.insert(0, trigger)
    return ", ".join(prefix + rest)


def _pixels(sample: Sample, spec: dict, rng: random.Random, *, fixed_flip=None):
    if is_link(sample.path):
        raise ValueError("image replaced by link")
    raw = sample.path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != sample.image_hash:
        raise ValueError("training image changed after indexing")
    width, height = sample.size
    with Image.open(io.BytesIO(raw)) as opened:
        image = ImageOps.exif_transpose(opened).convert("RGBA")
    scale = max(width / image.width, height / image.height)
    dimensions = tuple(max(out, math.ceil(n * scale)) for n, out in zip(image.size, sample.size))
    image = image.resize(dimensions, Image.Resampling.LANCZOS)
    margins = [n - size for n, size in zip(image.size, sample.size)]
    left, top = [rng.randint(0, n) if spec.get("randomCrop") else n // 2 for n in margins]
    image = image.crop((left, top, left + width, top + height))
    flip = bool(spec.get("flipAug")) and rng.random() < .5 if fixed_flip is None else fixed_flip
    if flip:
        image = ImageOps.mirror(image)
    alpha = image.getchannel("A")
    rgb = Image.new("RGB", sample.size, (127, 127, 127))
    rgb.paste(image, mask=alpha)
    saturation = rng.uniform(.85, 1.15) if spec.get("colorAug") else 1.
    if saturation != 1.:
        rgb = ImageEnhance.Color(rgb).enhance(saturation)
    tensor = torch.from_numpy(np.array(rgb)).permute(2, 0, 1).float().div_(127.5).sub_(1.)
    mask = (torch.from_numpy(np.array(alpha)).float().div_(255).unsqueeze(0)
            if spec.get("alphaMask") else torch.ones(1, height, width))
    if not bool(mask.any()):
        raise ValueError("fully transparent training target")
    key = digest([sample.image_hash, sample.size, left, top, flip, saturation, "rgb-1"])
    return tensor, mask, key


class ImageBatches:
    """Independent per-epoch ordering, with a single checkpointable cursor across buckets."""

    def __init__(self, config: dict, roots: dict[str, Path] | None = None, *, alignment=16):
        self.cfg = deepcopy(config)
        self.features = None
        self._queued = {}
        self.workers = None
        options = self.cfg.get("runtime", {})
        threads = options.get("numWorkers", 4)
        self.pin = options.get("pinMemory", True) and torch.cuda.is_available()
        self.prefetch = options.get("prefetchFactor", 2)
        if type(threads) is not int or not 0 <= threads <= 16 or type(self.prefetch) is not int or not 1 <= self.prefetch <= 16:
            raise ValueError("invalid loader concurrency")
        self._loader = None
        # Feature reads share the RAM LRU in one process. Only raw image decoding
        # is delegated to processes; no worker ever owns a model.
        self.process_count = threads if not self.cfg.get("caching", {}).get("cacheLatents", True) else 0
        if threads and not self.process_count:
            from concurrent.futures import ThreadPoolExecutor
            self.workers = ThreadPoolExecutor(max_workers=threads, thread_name_prefix="stelaxis-pixels")
        self.batch_size = _integer(self.cfg.get("batchSize", 1), "batch size")
        self.seed = self.cfg.get("seed")
        if self.seed is None:
            from ..parallel import active, seed
            self.seed = seed() if active() else secrets.randbelow(2**31)
        if type(self.seed) is not int or not 0 <= self.seed < 2**31:
            raise ValueError("invalid dataset seed")
        self.items, self.fingerprint = build_index(self.cfg, roots, alignment=alignment)
        self.epoch = self.position = 0
        self.count = sum(i.repeats for i in self.items)
        if self.count > 10_000_000:
            raise ValueError("too many repeat entries in a single epoch")
        self._order = self._schedule(self.epoch)
        self.batches_per_epoch = len(self._order)

    def _schedule(self, epoch):
        rng = random.Random(digest(["buckets", self.seed, epoch]))
        groups = defaultdict(list)
        for i, sample in enumerate(self.items):
            groups[sample.size].extend([i] * sample.repeats)
        order = []
        for group in groups.values():
            rng.shuffle(group)
            order.extend(group[i:i+self.batch_size] for i in range(0, len(group), self.batch_size))
        rng.shuffle(order)
        from ..parallel import rank, world
        size = world()
        if size > 1:
            # Equal optimizer steps on all workers. Pad only the last incomplete group.
            n = len(order)
            order.extend(order[i % n] for i in range((-n) % size))
            order = order[rank()::size]
        return order

    def __iter__(self):
        return self

    def _load(self, epoch, position, ix, item, reader, seed):
        spec = self.cfg["datasets"][item.group]
        rng = random.Random(digest([seed, epoch, position, ix, item.image_hash]))
        if reader and reader.latents and not dynamic_image(spec):
            flip = bool(spec.get("flipAug")) and rng.random() < .5
            key, row = reader.cached_image(item, spec, flip)
            # A cache miss may invoke a CUDA model. Defer it until the consumer requests the batch.
            if row is None:
                return None
            pixels, mask = row["z"], row["mask"]
        else:
            pixels, mask, key = _pixels(item, spec, rng)
        return pixels, mask, key, _caption(item.caption, spec, self.cfg.get("triggerWord", ""), rng)

    def _plan(self, reader):
        # Stay in the current epoch. Speculation must never advance the checkpoint cursor.
        limit = min(self.batches_per_epoch, self.position + self.prefetch + 1)
        budget = 128 * 1024**2
        for pos in range(self.position, limit):
            items = [self.items[i] for i in self._order[pos]]
            if pos != self.position:
                budget -= sum(w * h * 16 for w, h in (item.size for item in items))
                if budget < 0:
                    break
            if pos not in self._queued:
                self._queued[pos] = [
                    self.workers.submit(self._load, self.epoch, pos, i, item, reader, self.seed)
                    for i, item in enumerate(items)
                ]

    def _discard(self):
        self._loader = None
        for group in self._queued.values():
            for future in group:
                future.cancel()
        self._queued.clear()

    def __next__(self):
        if self.position == self.batches_per_epoch:
            self._discard()
            self.epoch += 1
            self.position = 0
            self._order = self._schedule(self.epoch)
        items = [self.items[i] for i in self._order[self.position]]
        reader = self.features
        if self.process_count:
            if self._loader is None:
                from .pixel_loader import pixel_loader
                self._loader = pixel_loader(self)
            results = next(self._loader)
        elif self.workers:
            self._plan(reader)
            futures = self._queued.pop(self.position)
            results = [future.result() for future in futures]
        else:
            results = [self._load(self.epoch, self.position, i, sample, reader, self.seed)
                       for i, sample in enumerate(items)]
        for i, value in enumerate(results):
            if value is not None:
                if reader and reader.latents and dynamic_image(self.cfg["datasets"][items[i].group]):
                    pixels, mask, key, caption = value
                    z, reduced = reader.uncached_image(pixels, mask)
                    results[i] = z, reduced, key, caption
                continue
            item = items[i]
            spec = self.cfg["datasets"][item.group]
            rng = random.Random(digest([self.seed, self.epoch, self.position, i, item.image_hash]))
            flip = bool(spec.get("flipAug")) and rng.random() < .5
            key, row = reader.image(item, spec, flip)
            caption = _caption(item.caption, spec, self.cfg.get("triggerWord", ""), rng)
            results[i] = row["z"], row["mask"], key, caption
        tensors, masks, keys, captions = zip(*results)
        text = None
        if reader and reader.text:
            from .features import combine_text
            text = combine_text([reader.caption(s, self.cfg["datasets"][item.group])
                                 for s, item in zip(captions, items)]).tensors()
        data = torch.stack(tensors)
        if self.pin:
            data = data.pin_memory()
        self.position += 1
        encoded = reader and reader.latents
        return MediaBatch(torch.empty(0) if encoded else data, list(captions),
                          torch.tensor([s.weight for s in items], dtype=torch.float32),
                          torch.stack(masks), torch.tensor([s.is_reg for s in items]), list(keys), [s.group for s in items],
                          data if encoded else None, text)

    def close(self):
        self._discard()
        if self.workers:
            self.workers.shutdown(wait=True, cancel_futures=True)
            self.workers = None

    def state_dict(self):
        return {"version": 1, "seed": self.seed, "epoch": self.epoch, "position": self.position,
                "fingerprint": self.fingerprint}

    def load_state_dict(self, state: dict):
        if not isinstance(state, dict) or state.get("version") != 1 or state.get("fingerprint") != self.fingerprint:
            raise ValueError("dataset or bucket configuration changed")
        for field, maximum in (("seed", 2**31-1), ("epoch", 2**63-1), ("position", self.batches_per_epoch)):
            if type(state.get(field)) is not int or not 0 <= state[field] <= maximum:
                raise ValueError(f"invalid dataset cursor {field}")
        if self.cfg.get("seed") is not None and state["seed"] != self.seed:
            raise ValueError("configured seed changed")
        self._discard()
        self.seed, self.epoch, self.position = state["seed"], state["epoch"], state["position"]
        self._order = self._schedule(self.epoch)
