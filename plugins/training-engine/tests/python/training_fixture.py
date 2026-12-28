"""Synthetic CPU-only test equipment. No training pack imports or registers this model."""
from __future__ import annotations

import io
import json
import os
import random
import sys
from pathlib import Path

os.environ["OMP_NUM_THREADS"] = os.environ["MKL_NUM_THREADS"] = "1"
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "runtime"))

import numpy as np
import torch
from PIL import Image
from torch import nn
from torch.nn import functional as F

from stelaxis_train.losses import add_noise, prediction_loss
from stelaxis_train.telemetry import PREFIX
from stelaxis_train.trainer import train

torch.set_num_threads(1)
TARGETS = ["query", "value", "project", "final"]
FINGERPRINT = "test-only:cpu-small-transformer-v1:synthetic-4-tokens"


class TinyDiT(nn.Module):
    def __init__(self):
        super().__init__()
        self.input = nn.Linear(4, 8)
        self.time = nn.Linear(1, 8)
        self.query = nn.Linear(8, 8)
        self.key = nn.Linear(8, 8)
        self.value = nn.Linear(8, 8)
        self.project = nn.Linear(8, 8)
        self.norm = nn.LayerNorm(8)
        self.final = nn.Linear(8, 4)
        self.forwards = 0

    def forward(self, x, t):
        self.forwards += 1
        h = self.input(x) + self.time(t[:, None, None])
        q, k, v = self.query(h), self.key(h), self.value(h)
        h = self.norm(h + self.project(F.scaled_dot_product_attention(q, k, v)))
        return self.final(h)


def tiny():
    with torch.random.fork_rng(devices=[]):
        torch.random.default_generator.manual_seed(89)
        return TinyDiT()


class Batches:
    batches_per_epoch = 8

    def __init__(self, stochastic=True):
        self.cursor, self.draws = 0, []
        self.stochastic = stochastic
        self.generator = torch.Generator(device="cpu").manual_seed(928)
        self.tokens = torch.randn(2, 4, 4, generator=self.generator)
        self.fixed = torch.randn(2, 4, 4, generator=self.generator)

    def __next__(self):
        self.cursor += 1
        if not self.stochastic:
            return self.tokens, self.fixed, torch.tensor([0.35, 0.7])
        ratio = random.random() + float(np.random.random())
        scale = 0.8 + 0.1 * ratio
        draw = torch.rand(2, generator=self.generator)
        eps = torch.randn_like(self.tokens)
        self.draws.append((self.cursor, ratio, float(draw[0]), float(eps[0, 0, 0])))
        return self.tokens.roll(self.cursor % 4, 1) * scale, eps, draw

    def state_dict(self):
        return {"cursor": self.cursor, "generator": self.generator.get_state()}

    def load_state_dict(self, state):
        self.cursor = state["cursor"]
        self.generator.set_state(state["generator"])


def compute_loss(model, batch, cfg):
    x, noise, times = batch
    noisy = add_noise(x, cfg["diffusion"], timesteps=times, noise=noise)
    return prediction_loss(model(noisy.inputs, noisy.timesteps), noisy, cfg["diffusion"])


def sample(model, options, path):
    values = model(torch.randn(1, 4, 4), torch.tensor([0.5]))
    pixels = (values.sigmoid() * 255).byte().numpy()[0]
    Image.fromarray(pixels).resize((options["width"], options["height"])).save(path)


def config(steps=20):
    return {
        "schemaVersion": 3, "modelPackId": "test-only", "steps": steps, "batchSize": 2, "gradAccum": 2,
        "seed": 314, "deterministic": True, "jobName": "tiny",
        "network": {"linearDim": 4, "linearAlpha": 4, "networkDropout": 0.1, "rankDropout": 0.1},
        "optimizer": {"type": "adamw", "lr": 0.015, "weightDecay": 0.02, "maxGradNorm": 0.9},
        "runtime": {"mixedPrecision": "fp32", "savePrecision": "fp32", "quantizeMode": "none"},
        "saving": {"saveState": False, "saveStateOnEnd": True, "ema": {"enabled": True, "decay": 0.9}},
        "sampling": {"width": 64, "height": 64, "useEma": True},
        "scheduler": {"type": "cosine", "warmupSteps": 2, "minLrRatio": 0.1},
        "diffusion": {"noiseScheduler": "flowmatch", "lossType": "l2"},
    }


class Events(io.StringIO):
    def __init__(self, root: Path, events: dict | None = None):
        super().__init__()
        self.root, self.events = root, events or {}
        self.records = []

    def write(self, text: str):
        assert text.startswith(PREFIX) and text.endswith('\n')
        assert len(text.encode()) <= 65536
        item = json.loads(text[len(PREFIX):])
        self.records.append(item)
        if "loss" in item:
            for kind, payload in self.events.get(item["step"], {}).items():
                pending = self.root / "control" / (kind + ".tmp")
                pending.write_text(json.dumps(payload), encoding="utf-8")
                pending.replace(pending.with_suffix(".json"))
        return super().write(text)

    @property
    def losses(self):
        return [row["loss"] for row in self.records if "loss" in row]


def execute(root: Path, cfg: dict, events=None, batches=None, *, fingerprint=FINGERPRINT, loss=compute_loss,
            sampler=sample, model=None, targets=TARGETS):
    stream = Events(root, events)
    batches = batches if batches is not None else Batches()
    model = model if model is not None else tiny()
    result = train(cfg, model=model, batches=batches, target_modules=targets, compute_loss=loss, run_dir=root,
                   sample=sampler, fingerprint=fingerprint, stream=stream)
    return result, model, batches, stream
