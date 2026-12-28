"""GGUF is inference-only here. Identify families from the tensor directory."""
from __future__ import annotations

from typing import BinaryIO

from .formats import HEADER_LIMIT, MAX_KEYS, Rejected

_WIDTH = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}
_BAD = "TRUNCATED_OR_CORRUPT_GGUF"


class _Table:
    def __init__(self, stream: BinaryIO, size: int):
        self.file = stream
        self.remaining = min(size, HEADER_LIMIT)
        self.budget = 250_000

    def take(self, length: int, *, skip: bool = False) -> bytes:
        if length > self.remaining:
            raise Rejected(_BAD)
        self.remaining -= length
        if skip:
            self.file.seek(length, 1)
            return b""
        part = self.file.read(length)
        if len(part) != length:
            raise Rejected(_BAD)
        return part

    def number(self, length: int) -> int:
        return int.from_bytes(self.take(length), "little")

    def text(self) -> str:
        length = self.number(8)
        if length > 4096:
            raise Rejected(_BAD)
        return self.take(length).decode("utf-8")

    def skip(self, kind: int, count: int = 1, depth: int = 0) -> None:
        if depth > 4:
            raise Rejected(_BAD)
        if kind in _WIDTH:
            self.take(count * _WIDTH[kind], skip=True)
            return
        self.budget -= count
        if self.budget < 0:
            raise Rejected(_BAD)
        for _ in range(count):
            if kind == 8:
                self.take(self.number(8), skip=True)
            elif kind == 9:
                self.skip(self.number(4), self.number(8), depth + 1)
            else:
                raise Rejected(_BAD)


def read_gguf(stream: BinaryIO, size: int) -> tuple[str, list[str]]:
    table = _Table(stream, size)
    if table.take(4) != b"GGUF" or table.number(4) not in (2, 3):
        raise Rejected(_BAD)
    tensors, kvs = table.number(8), table.number(8)
    if not 0 < tensors <= MAX_KEYS or kvs > MAX_KEYS:
        raise Rejected(_BAD)
    tag = ""
    for _ in range(kvs):
        name, kind = table.text(), table.number(4)
        if name == "general.architecture" and kind == 8:
            tag = table.text().lower()
        else:
            table.skip(kind)
    names = set()
    for _ in range(tensors):
        name = table.text()
        rank = table.number(4)
        if rank > 8:
            raise Rejected(_BAD)
        table.take(8 * rank + 12, skip=True)
        for prefix in ("model.diffusion_model.", "diffusion_model.", "transformer.", "net."):
            if name.startswith(prefix):
                name = name[len(prefix):]
                break
        names.add(name)
    family = "unknown"
    if {"txtfusion.projector.weight", "text_fusion.projector.weight"} & names and any(
        key.endswith(("attn.wq.weight", "attn.to_q.weight")) for key in names
    ):
        family = "krea2"
    elif {"final_linear_video.weight", "shared_block_modulation.weight"} & names and (
        "layers.0.proj.ffn_up_gate.weight" in names
    ):
        family = "moss_image"
    elif "x_embedder.proj.1.weight" in names and "llm_adapter.embed.weight" in names:
        family = "anima"
    reasons = ["GGUF_QUANTIZED_INFERENCE_ONLY"]
    if family != "unknown":
        if not kvs:
            reasons.append("GGUF_ZERO_KV_RESOLVED_BY_TENSOR_TABLE")
        elif tag and tag != family:
            reasons.append("GGUF_ARCH_HEADER_SPOOFED")
    return family, reasons
