"""Index metadata without importing torch during inspection."""
from .index import build_index, bucket_size

__all__ = ["build_index", "bucket_size", "ImageBatches", "MediaBatch"]


def __getattr__(name):
    if name in ("ImageBatches", "MediaBatch"):
        from . import stream
        return getattr(stream, name)
    raise AttributeError(name)
