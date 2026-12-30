"""Order-preserving raw pixel workers. No model, credentials, or CUDA handles in worker state."""
from __future__ import annotations

import random
import torch

from .index import digest


class PixelGroups(torch.utils.data.Dataset):
    def __init__(self, batches):
        self.items = batches.items
        self.order = batches._order
        self.epoch, self.seed = batches.epoch, batches.seed
        self.specs = [{key: value for key, value in spec.items() if key in (
            "alphaMask", "colorAug", "randomCrop", "flipAug", "isReg", "keepTokens",
            "tokenDropout", "captionDropout", "shuffleTokens",
        )} for spec in batches.cfg["datasets"]]
        self.trigger = batches.cfg.get("triggerWord", "")

    def __len__(self):
        return len(self.order)

    def __getitem__(self, position):
        from .stream import _caption, _pixels
        result = []
        for ix, index in enumerate(self.order[position]):
            item = self.items[index]
            spec = self.specs[item.group]
            rng = random.Random(digest([self.seed, self.epoch, position, ix, item.image_hash]))
            pixels, mask, key = _pixels(item, spec, rng)
            result.append((pixels, mask, key, _caption(item.caption, spec, self.trigger, rng)))
        return result


def pixel_loader(batches):
    # A private generator prevents worker startup and cursor restoration from consuming training RNG.
    return iter(torch.utils.data.DataLoader(
        PixelGroups(batches), batch_size=None, sampler=range(batches.position, batches.batches_per_epoch),
        num_workers=batches.process_count, prefetch_factor=batches.prefetch, pin_memory=batches.pin,
        generator=torch.Generator().manual_seed(batches.seed + batches.epoch), multiprocessing_context="spawn",
    ))
