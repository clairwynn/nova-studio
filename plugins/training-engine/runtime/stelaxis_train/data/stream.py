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


def _pixels(sample: Sample, spec: dict, rng: random.Random):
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
    flip = bool(spec.get("flipAug")) and rng.random() < .5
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

    def __next__(self):
        if self.position == self.batches_per_epoch:
            self.epoch += 1
            self.position = 0
            self._order = self._schedule(self.epoch)
        items = [self.items[i] for i in self._order[self.position]]
        tensors, masks, keys, captions = [], [], [], []
        for ix, item in enumerate(items):
            spec = self.cfg["datasets"][item.group]
            rng = random.Random(digest([self.seed, self.epoch, self.position, ix, item.image_hash]))
            pixels, mask, key = _pixels(item, spec, rng)
            tensors.append(pixels)
            masks.append(mask)
            keys.append(key)
            captions.append(_caption(item.caption, spec, self.cfg.get("triggerWord", ""), rng))
        self.position += 1
        return MediaBatch(torch.stack(tensors), captions, torch.tensor([s.weight for s in items], dtype=torch.float32),
                          torch.stack(masks), torch.tensor([s.is_reg for s in items]), keys, [s.group for s in items])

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
        self.seed, self.epoch, self.position = state["seed"], state["epoch"], state["position"]
        self._order = self._schedule(self.epoch)
