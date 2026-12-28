"""Only explicitly installed, reviewed image families are importable."""
from .anima import Pack as Anima
from .krea2 import Pack as Krea2
from .moss_image import Pack as MossImage

PACKS = {cls.pack_id: cls for cls in (MossImage, Krea2, Anima)}


def load(pack_id: str):
    if pack_id not in PACKS:
        raise ValueError("unsupported built-in model pack")
    return PACKS[pack_id]()
