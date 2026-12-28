"""Scoped random state for resumable training and independent preview sampling."""
from __future__ import annotations

import random
from contextlib import contextmanager

import numpy as np
import torch


def capture(device: torch.device) -> dict:
    result = {"python": random.getstate(), "numpy": np.random.get_state(), "torch": torch.get_rng_state()}
    if device.type == "cuda":
        result["cuda"] = torch.cuda.get_rng_state(device)
    return result


def restore(state: dict, device: torch.device) -> None:
    if ("cuda" in state) != (device.type == "cuda"):
        raise ValueError("checkpoint RNG device does not match the training device")
    random.setstate(state["python"])
    np.random.set_state(state["numpy"])
    torch.set_rng_state(state["torch"])
    if "cuda" in state:
        torch.cuda.set_rng_state(state["cuda"], device)


@contextmanager
def isolated(device: torch.device, seed: int | None, deterministic: bool | None = None):
    previous = capture(device)
    mode = torch.are_deterministic_algorithms_enabled()
    warn = torch.is_deterministic_algorithms_warn_only_enabled()
    try:
        if deterministic is not None:
            torch.use_deterministic_algorithms(deterministic)
        if seed is not None:
            random.seed(seed)
            np.random.seed(seed % (1 << 32))
            torch.random.default_generator.manual_seed(seed)
            if device.type == "cuda":
                with torch.cuda.device(device):
                    torch.cuda.manual_seed(seed)
        yield
    finally:
        torch.use_deterministic_algorithms(mode, warn_only=warn)
        restore(previous, device)
