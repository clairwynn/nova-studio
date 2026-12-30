"""Prune only immutable, confirmed, unreferenced periodic saves from this session."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Callable

from . import Saved, _MANIFEST, _STATE_FILES, _known_file, digest_file, verify_state


def host_pruned(item: Saved) -> bool:
    """Acknowledge only a completed, hash-bound host transaction, never a request to unlink."""
    run = item.weights.parent.parent
    receipt = run / "control" / "retired" / (item.weights_sha256 + ".json")
    try:
        if (item.ema or item.export_sha256 or item.weights.exists() or item.weights.is_symlink()
                or (item.state and (item.state.exists() or item.state.is_symlink()))
                or not receipt.is_file() or receipt.resolve() != receipt or receipt.stat().st_size > 4096):
            return False
        return json.loads(receipt.read_bytes()) == {"name": item.weights.name, "sha": item.weights_sha256,
                                                   "state": item.state_sha256}
    except (ValueError, OSError):
        return False


class Retention:
    def __init__(self, output: Path, binding: str, limit: int, can_prune: Callable[[Saved], bool] | None):
        self.output, self.binding = output, binding
        self.limit, self.can_prune = limit, can_prune
        self.periodic: list[Saved] = []

    def _verified_files(self, item: Saved) -> list[Path]:
        files = []
        for path, digest in ((item.weights, item.weights_sha256), (item.ema, item.ema_sha256)):
            if path is None:
                continue
            _known_file(path)
            if path.parent != self.output or digest_file(path) != digest:
                raise ValueError("periodic file changed after creation")
            files.append(path)
        if item.state is not None:
            if item.state.parent != self.output / "state":
                raise ValueError("unexpected state directory")
            verified = verify_state(item.state, self.binding)
            if verified.get("reason") != "periodic" or digest_file(item.state / _MANIFEST) != item.state_sha256:
                raise ValueError("unexpected state revision")
            files.extend(item.state / name for name in (*_STATE_FILES, _MANIFEST))
        return files

    def observe(self, item: Saved, reason: str) -> None:
        if self.limit <= 0:
            return
        if reason == "periodic":
            self.periodic.append(item)
        if self.can_prune is None:
            return
        for previous in self.periodic[:-self.limit]:
            # The host must positively confirm the complete transfer, matching hashes
            # and absence of references. Never infer either from a newer local save.
            if self.can_prune(previous) is not True:
                continue
            if self.can_prune is host_pruned:
                self.periodic.remove(previous)
                continue
            try:
                files = self._verified_files(previous)
                for file in files:
                    file.unlink()
                if previous.state:
                    previous.state.rmdir()
            except (OSError, ValueError):
                continue
            self.periodic.remove(previous)

    @property
    def deferred(self) -> int:
        return max(0, len(self.periodic) - self.limit)
