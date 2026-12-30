"""Immutable, content-addressed image index. No user paths are sent to telemetry."""
from __future__ import annotations

import hashlib
import json
import math
from collections import Counter
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path



FORMATS = {".jpeg", ".jpg", ".png", ".webp", ".bmp"}


def hash_stream(stream) -> str:
    sha = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        sha.update(block)
    return sha.hexdigest()


def digest(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False,
                                     separators=(",", ":")).encode()).hexdigest()


def _integer(value, label: str, maximum=65536) -> int:
    if type(value) is not int or not 1 <= value <= maximum:
        raise ValueError(f"{label} is not a valid positive integer")
    return value


@dataclass(frozen=True)
class Sample:
    path: Path
    group: int
    image_hash: str
    caption: str
    size: tuple[int, int]
    weight: float
    is_reg: bool
    repeats: int


@lru_cache(256)
def _candidate_buckets(minimum: int, maximum: int, step: int, target: int):
    # Retain several near-target areas, avoiding a square crop of a panorama.
    first = math.ceil(minimum / step) * step
    last = maximum // step * step
    if first > last or (last - first) // step > 4096:
        raise ValueError("incompatible resolution limits and bucket step")
    area = min(last, max(first, target)) ** 2
    for_width = set()
    for width in range(first, last + 1, step):
        ideal = area / width / step
        for n in (math.floor(ideal), math.ceil(ideal)):
            height = max(first, min(last, n * step))
            for_width.add((width, height))
    return tuple(sorted(for_width))


def bucket_size(width: int, height: int, resolution: int, options: dict, alignment=16):
    target = _integer(resolution, "resolution", 16384)
    step = math.lcm(_integer(options.get("step", 64), "bucket step"), alignment)
    minimum = _integer(options.get("minRes", 256), "minRes", 16384)
    maximum = _integer(options.get("maxRes", 1536), "maxRes", 16384)
    if minimum > maximum:
        raise ValueError("minimum bucket exceeds maximum")
    fixed = not options.get("enabled", True)
    if options.get("noUpscale"):
        if min(width, height) < alignment:
            raise ValueError("image too small for native latent alignment")
        first = max(step, math.ceil(minimum / step) * step)
        if min(width, height) < first:
            # A small input gets an aligned bucket without increasing its native dimensions.
            step = alignment
            minimum = alignment
        target = min(target, math.isqrt(width * height))
        if fixed:
            target = min(target, width, height)
    if fixed:
        side = target // alignment * alignment
        if not side:
            raise ValueError("resolution below model alignment")
        return (side, side)
    choices = _candidate_buckets(minimum, maximum, step, target)
    if options.get("noUpscale"):
        choices = [(w, h) for w, h in choices if w <= width and h <= height]
        if not choices:
            w = min(width, maximum) // step * step
            h = min(height, maximum) // step * step
            if min(w, h) < step:
                raise ValueError("no bucket fits within image")
            return (w, h)
    def error(size):
        w, h = size
        return abs(math.log(w * height / (h * width))) + .45 * abs(math.log(w * h / target**2))
    return min(choices, key=error)


def is_link(path: Path) -> bool:
    return path.is_symlink() or getattr(path, "is_junction", lambda: False)()


def _images(root: Path):
    stack = [root]
    while stack:
        folder = stack.pop()
        for child in sorted(folder.iterdir(), key=lambda p: (p.name.casefold(), p.name)):
            if child.name.startswith(".") or (child.name.startswith("_") and child.is_dir()):
                continue
            if is_link(child):
                raise ValueError("linked file or folder in dataset")
            if child.is_dir():
                stack.append(child)
            elif child.is_file() and child.suffix.lower() in FORMATS:
                yield child


def _tags(caption):
    return set(tag.strip().casefold() for tag in caption.split(",") if tag.strip())


def build_index(cfg: dict, roots: dict[str, Path] | None = None, *, alignment: int = 16):
    from PIL import Image
    groups = cfg.get("datasets", [])
    if not any(not group.get("isReg") for group in groups):
        raise ValueError("at least one primary dataset is required")
    samples, identity = [], []
    for i, spec in enumerate(groups):
        # Host-resolved staging directories supersede paths from the desktop.
        folder = (roots or {}).get(spec.get("id")) or spec.get("localPath")
        if not folder or is_link(Path(folder)) or not Path(folder).is_dir():
            raise ValueError(f"dataset {i+1}: expected a local image directory")
        root = Path(folder).resolve(strict=True)
        ext = spec.get("captionExt", "txt")
        if not isinstance(ext, str) or not ext or not ext.replace("_", "a").replace("-", "a").isalnum():
            raise ValueError("invalid caption extension")
        repeats = _integer(spec.get("repeats", 1), "repeats")
        base = spec.get("weight", 1)
        if type(base) not in (int, float) or base <= 0 or not math.isfinite(base):
            raise ValueError("dataset weight must be positive")
        resolutions = spec.get("resolution", [cfg.get("resolution", 1024)])
        if not isinstance(resolutions, list) or not resolutions:
            raise ValueError("missing resolution")
        entries = []
        for path in _images(root):
            sidecar = path.with_suffix("." + ext)
            if is_link(sidecar) or sidecar == path:
                raise ValueError("invalid caption source")
            if sidecar.exists() and (not sidecar.is_file() or sidecar.stat().st_size > 2**20):
                raise ValueError("invalid caption size")
            caption = sidecar.read_text(encoding="utf-8-sig").strip() if sidecar.exists() else ""
            with Image.open(path) as source:
                width, height = source.size
                if source.getexif().get(274) in (5, 6, 7, 8):
                    width, height = height, width
            with path.open("rb") as stream:
                checksum = hash_stream(stream)
            entries.append((path, caption, width, height, checksum))
            identity.append((i, path.relative_to(root).as_posix(), checksum, digest(caption)))
        if not entries:
            raise ValueError(f"dataset {i+1} contains no images")
        counts = Counter(tag for _, c, *_ in entries for tag in _tags(c))
        freqs = []
        for _, caption, *_ in entries:
            tags = _tags(caption)
            freqs.append(sum(1 / counts[t] for t in tags) / len(tags) if tags else 1 / len(entries))
        mean = sum(freqs) / len(freqs)
        for (path, caption, w, h, checksum), frequency in zip(entries, freqs):
            is_reg = bool(spec.get("isReg"))
            weight = base * (frequency / mean if spec.get("tagFreqWeight") and not is_reg else 1)
            for res in resolutions:
                size = bucket_size(w, h, res, cfg.get("bucketing", {}), alignment)
                samples.append(Sample(path, i, checksum, caption, size, weight, is_reg, repeats))
    settings = [{k: v for k, v in spec.items() if k != "localPath"} for spec in groups]
    key = digest([identity, settings, cfg.get("bucketing", {}), cfg.get("triggerWord", ""),
                  cfg.get("batchSize", 1), alignment, cfg.get("resolution", 1024)])
    return samples, key
