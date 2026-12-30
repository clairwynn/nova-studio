"""Run a preview without advancing the optimizer or the training random state."""
from __future__ import annotations

import os
import uuid
from pathlib import Path

from . import parallel
from .checkpoints import directory
from .memory import attention
from .telemetry import wire_path
from .training_session import Session


def render_preview(job: Session, sample, options: dict) -> Path:
    with job.group.full():
        result = _sample_once(job, sample, options) if job.group.primary else None
    return parallel.primary(result)


def _sample_once(job: Session, sample, options: dict) -> Path:
    from PIL import Image
    folder = directory(job.output / "samples")
    filename = f"step_{job.step}_{uuid.uuid4().hex[:12]}.png"
    scratch = directory(job.run / "preview-staging") / filename
    target = folder / filename
    with job.preview(options.get("seed")), attention(job.cfg["runtime"]):
        sample(job.model, options, scratch)
    if scratch.resolve() != scratch or not scratch.is_file():
        raise ValueError("sample output missing or not a regular file")
    with Image.open(scratch) as check:
        if check.format != "PNG" or check.size != (options["width"], options["height"]):
            raise ValueError("sample dimensions or format do not match the request")
        check.verify()
    os.replace(scratch, target)
    job.telemetry.emit(step=job.step, samplePath=wire_path(target, job.run))
    return target
