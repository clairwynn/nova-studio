"""media-v1 hands only individually verified video or image-pair records to an approved Pack."""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
import re

from ..config import Job, local
from .index import digest

_VIDEO = re.compile(r"(\d{6})\.(?:mp4|mov|webm)")
_PAIR = re.compile(r"(\d{6})_(src|tgt)\.(?:png|jpe?g|webp|bmp)")
_CAPTION = re.compile(r"(\d{6})\.txt")


@dataclass(frozen=True)
class MediaSample:
    group: int
    path: Path
    sha256: str
    caption: str
    peer: Path | None
    peer_sha256: str | None


def _member(path, caption, stop):
    local(path, file=True)
    before = path.stat()
    if before.st_nlink != 1 or not before.st_size or caption and before.st_size > 1024**2:
        raise ValueError("unexpected media file")
    stamp = sha256()
    text = b""
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024**2), b""):
            if stop and stop():
                raise InterruptedError("cancelled while verifying training media")
            stamp.update(block)
            if caption:
                text += block
                if len(text) > 1024**2:
                    raise ValueError("invalid media caption size")
    after = path.stat()
    for field in ("st_dev", "st_ino", "st_size", "st_mtime_ns", "st_ctime_ns", "st_nlink"):
        if getattr(before, field) != getattr(after, field):
            raise ValueError("media changed during verification")
    if b"\x00" in text:
        raise ValueError("invalid media caption")
    return before.st_size, stamp.hexdigest(), text.decode("utf-8-sig")


def _album(group, location, kind, expected, stop):
    records, manifest = {}, []
    for path in sorted(location.iterdir()):
        if len(manifest) >= 300000:
            raise ValueError("too many media files")
        label = _CAPTION.fullmatch(path.name)
        match = label or (_VIDEO if kind == "video" else _PAIR).fullmatch(path.name)
        if not match:
            raise ValueError("unexpected staged media filename")
        fields = records.setdefault(int(match[1]), {})
        role = "caption" if label else "src" if kind == "video" else match[2]
        if role in fields:
            raise ValueError("ambiguous media entry")
        size, stamp, text = _member(path, bool(label), stop)
        manifest.append([path.name, size, stamp])
        fields[role] = text if label else (path, stamp)
    if not 0 < len(records) <= 100000 or digest(manifest) != expected:
        raise ValueError("media inventory differs from host approval")
    for number in range(len(records)):
        fields = records.get(number, {})
        if "src" not in fields or (kind == "edit") != ("tgt" in fields):
            raise ValueError("missing media or unpaired target")
        path, stamp = fields["src"]
        peer, peer_stamp = fields.get("tgt", (None, None))
        yield MediaSample(group, path, stamp, fields.get("caption", ""), peer, peer_stamp)


def verified_samples(job: Job, stop=None):
    cfg = job.config
    if (job.modality not in ("video", "edit") or job.execution != "adapter" or not job.media_digests
            or len(job.media_digests) != len(cfg["datasets"]) or cfg.get("validationDataset")
            or cfg.get("sampling", {}).get("enabled") or cfg.get("caching", {}).get("cacheDirOverride")
            or cfg.get("runtime", {}).get("distributedMode", "single") != "single"):
        raise ValueError("unsupported media adapter job")
    result = []
    for group, item in enumerate(cfg["datasets"]):
        root = job.root / "datasets"
        if len(cfg["datasets"]) > 1:
            root /= str(group)
        if not item.get("id") or item.get("captionExt") != "txt" or local(item["localPath"]) != root:
            raise ValueError("expected host-staged album")
        result.extend(_album(group, root, job.modality, job.media_digests[group], stop))
    return tuple(result)


def batch_stream(pack, cfg, records, components):
    from ..training_options import prepare
    batches = pack.build_batches(cfg, records, components=components)
    close = getattr(batches, "close", None)
    try:
        stamp = getattr(batches, "fingerprint", None)
        if (not callable(close) or not isinstance(stamp, str) or not re.fullmatch("[a-f0-9]{64}", stamp)
                or type(getattr(batches, "batches_per_epoch", None)) is not int):
            raise TypeError("media-v1 requires a checkpointable batch stream with a SHA-256 identity")
        prepare(cfg, batches)
        return batches
    except Exception:
        if callable(close):
            close()
        raise
