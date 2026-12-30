"""Optional content-addressed caches. Only frozen, repeatable transforms can enter the cache."""
from collections import OrderedDict
import threading
from pathlib import Path
from ..tensor_paths import native
import os
import uuid
import torch
from safetensors import safe_open
from safetensors.torch import save_file

from .index import digest, is_link


class TensorCache:
    def __init__(self, model_binding: str, root: Path | None, limit_bytes=512 * 1024**2, *, disk_kinds=None):
        self.namespace = digest(["features-v2", model_binding])
        self.disk_kinds = disk_kinds
        self._lock = threading.RLock()
        self.hits = self.misses = self.evictions = 0
        # The key already binds the full namespace. Keep Windows paths short.
        self.root = Path(root) / "stelaxis-features" if root else None
        if self.root is not None:
            if any(is_link(p) for p in [self.root, *self.root.parents]):
                raise ValueError("linked cache directory")
            self.root = Path(native(self.root))
            self.root.mkdir(parents=True, exist_ok=True)
        self.limit = limit_bytes
        self.memory = OrderedDict()
        self.size = 0

    def _remember(self, key, values):
        total = sum(t.numel() * t.element_size() for t in values.values())
        if total <= self.limit:
            while self.memory and self.size + total > self.limit:
                _, (_, n) = self.memory.popitem(last=False)
                self.size -= n
                self.evictions += 1
            self.memory[key] = values, total
            self.size += total
        else:
            self.evictions += 1

    def disk_enabled(self, kind):
        return self.root is not None and (self.disk_kinds is None or kind in self.disk_kinds)

    def get(self, kind, source, encode=None):
        with self._lock:
            return self._get(kind, source, encode)

    def _get(self, kind, source, encode):
        key = digest([self.namespace, kind, source])
        if key in self.memory:
            self.hits += 1
            self.memory.move_to_end(key)
            values = self.memory[key][0]
        else:
            file = Path(native(self.root / (key + ".safetensors"))) if self.disk_enabled(kind) else None
            if file and is_link(file):
                raise ValueError("linked feature cache")
            if file and file.is_file():
                self.hits += 1
                with safe_open(native(file), framework="pt", device="cpu") as data:
                    if (data.metadata() or {}).get("key") != key:
                        raise ValueError("feature cache identity changed")
                    values = {k: data.get_tensor(k).clone() for k in data.keys()}
                    if not values or not all(torch.isfinite(v).all() for v in values.values()):
                        raise ValueError("invalid cached tensor")
            else:
                if encode is None:
                    return None
                self.misses += 1
                with torch.no_grad():
                    values = {k: t.detach().cpu().contiguous().clone() for k, t in encode().items()}
                if not values or not all(torch.isfinite(t).all() for t in values.values()):
                    raise ValueError("invalid encoded features")
                if file:
                    scratch = file.with_name("." + uuid.uuid4().hex + ".tmp")
                    try:
                        save_file(values, native(scratch), metadata={"key": key})
                        os.replace(native(scratch), native(file))
                    finally:
                        scratch.unlink(missing_ok=True)
            self._remember(key, values)
        return {k: v.clone() for k, v in values.items()}


def check_caching(cfg):
    datasets = cfg["datasets"]
    cache = cfg.get("caching", {})
    network = cfg.get("network", {})
    if cache.get("cacheTextEmbeddings") and (network.get("trainTextEncoder") or network.get("trainTextEncoder2")):
        raise ValueError("cannot cache while training a text encoder")
    budget = cache.get("ramCacheMb", 512)
    if type(budget) is not int or not 0 <= budget <= 65536:
        raise ValueError("invalid feature cache memory budget")
    for i, spec in enumerate(datasets):
        if cache.get("cacheLatents", True) and dynamic_image(spec):
            import warnings
            warnings.warn(f"dataset {i+1}: random crop or color adjustment bypasses latent cache", RuntimeWarning)
        if cache.get("cacheTextEmbeddings") and dynamic_caption(spec):
            import warnings
            warnings.warn(f"dataset {i+1}: variable captions bypass text cache", RuntimeWarning)


def dynamic_image(spec):
    return bool(spec.get("colorAug") or spec.get("randomCrop"))


def dynamic_caption(spec):
    return bool(spec.get("shuffleTokens") or spec.get("tokenDropout") or spec.get("captionDropout"))
