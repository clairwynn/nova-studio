"""Atomically claim control files and acknowledge changes only at step boundaries."""
from __future__ import annotations

import hashlib
import os
import re
import signal
import threading
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from ..telemetry import LINE_LIMIT, Telemetry, parse_command
from ..training_options import number, positive_int

ORDER = ("patch_params", "sample_now", "save_now", "pause", "graceful_stop")
PATCH_RATES = {"lr", "unetLr", "textEncoderLr", "textEncoder2Lr", "loraPlusLrRatio", "weightDecay", "maxGradNorm"}
SAMPLE_REQUIRED = {"prompt", "steps", "guidanceScale", "width", "height"}
SAMPLE_OPTIONAL = {"negativePrompt", "seed", "sampler"}
SAMPLE_FIELDS = SAMPLE_REQUIRED | SAMPLE_OPTIONAL
SAMPLE_SAMPLERS = ("euler", "flowmatch", "flowmatch_euler")
REQUEST_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")


class _StopRequest:
    requested = False

    def mark(self, _number, _frame):
        self.requested = True

    def is_set(self) -> bool:
        return self.requested


@contextmanager
def training_signals():
    """For the standalone CLI only. Signal handlers never save files or emit events."""
    if threading.current_thread() is not threading.main_thread():
        raise RuntimeError("training signal handlers require the main thread")
    previous = {}
    stop = _StopRequest()
    try:
        for name in ("SIGTERM", "SIGUSR1"):
            signum = getattr(signal, name, None)
            if signum is not None:
                previous[signum] = signal.signal(signum, stop.mark)
        yield stop
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)


def _validate(kind: str, values: dict) -> None:
    if kind == "patch_params":
        if not values or values.keys() - PATCH_RATES - {"saveEverySteps", "samplePrompts"}:
            raise ValueError("invalid online patch")
        for field in values.keys() & PATCH_RATES:
            number(values[field], field, zero=field in ("weightDecay", "maxGradNorm"))
        if "saveEverySteps" in values:
            positive_int(values["saveEverySteps"], "saveEverySteps", 0)
        if "samplePrompts" in values:
            texts = values["samplePrompts"]
            if (not isinstance(texts, list) or len(texts) > 128
                    or any(not isinstance(t, str) or "\0" in t or len(t) > 4096 for t in texts)):
                raise ValueError("invalid sample prompts")
    elif kind == "sample_now":
        if not SAMPLE_REQUIRED.issubset(values.keys()) or values.keys() - SAMPLE_FIELDS:
            raise ValueError("unexpected sample options")
        if not isinstance(values["prompt"], str) or "\0" in values["prompt"] or len(values["prompt"]) > 4096:
            raise ValueError("invalid sample prompt")
        if "negativePrompt" in values:
            neg = values["negativePrompt"]
            if not isinstance(neg, str) or "\0" in neg or len(neg) > 4096:
                raise ValueError("invalid sample negativePrompt")
        if "seed" in values and values["seed"] is not None:
            if positive_int(values["seed"], "seed", 0) > 2147483647:
                raise ValueError("invalid sample seed")
        if "sampler" in values:
            if not isinstance(values["sampler"], str) or values["sampler"] not in SAMPLE_SAMPLERS:
                raise ValueError("invalid sample sampler")
        for key in ("width", "height"):
            size = positive_int(values[key], key, 64)
            if size > 8192 or size % 16:
                raise ValueError("sample dimensions must be a multiple of 16 between 64 and 8192")
        if positive_int(values.get("steps", 20), "steps") > 1000:
            raise ValueError("too many sample steps")
        number(values.get("guidanceScale", 4), "guidanceScale", zero=True)
    elif values:
        raise ValueError("unexpected command arguments")


def apply_patch(cfg: dict, patch: dict, scheduler) -> None:
    _validate("patch_params", patch)
    options = cfg["optimizer"].copy()
    options.update({key: patch[key] for key in patch.keys() & PATCH_RATES})
    scheduler.rebaseline_lrs(options)
    if "weightDecay" in patch:
        for group in scheduler.optimizer.param_groups:
            group["weight_decay"] = patch["weightDecay"]
    cfg["optimizer"] = options
    if "saveEverySteps" in patch:
        cfg["saving"]["saveEverySteps"] = patch["saveEverySteps"]
    if "samplePrompts" in patch:
        cfg["sampling"]["prompts"] = patch["samplePrompts"]


def identity(request_id: str) -> str:
    return hashlib.sha256(request_id.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class Command:
    kind: str
    request_id: str
    values: dict
    path: Path


class Inbox:
    def __init__(self, root: Path, telemetry: Telemetry, seen: list[str]):
        self.root = root
        self.done = root / "processed"
        self.pending = root / "processing"
        self.telemetry = telemetry
        self.seen = set(seen)
        for path in (self.root, self.done, self.pending):
            path.mkdir(exist_ok=True)
            if path.resolve() != path:
                raise ValueError("unexpected control directory link")
        # Claimed but unacknowledged work must not be applied a second time.
        for path in self.pending.glob("*.json"):
            self._recover(path)

    def _recover(self, path: Path) -> None:
        if path.is_symlink() or not path.is_file():
            raise ValueError("unexpected entry in command journal")
        try:
            with path.open("rb") as file:
                payload = parse_command(file.read(LINE_LIMIT + 1))
            request_id = payload["requestId"]
            if not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id):
                raise ValueError("invalid request ID")
        except (KeyError, ValueError, RecursionError, OverflowError):
            self._reject(path, "invalid", 0)
            return
        digest = identity(request_id)
        status = "duplicate" if digest in self.seen else "unconfirmed"
        self.seen.add(digest)
        os.replace(path, self.done / (digest + ".json"))
        self.telemetry.emit(requestId=request_id, controlAck={"requestId": request_id, "status": status})

    def _reject(self, path: Path, kind: str, step: int, rid=None) -> None:
        os.replace(path, self.done / ("rejected-" + uuid.uuid4().hex + ".json"))
        ack = {"kind": kind, "status": "rejected"}
        if isinstance(rid, str) and REQUEST_ID.fullmatch(rid):
            ack["requestId"] = rid
        self.telemetry.emit(step=step, controlAck=ack)

    def claim(self, step: int) -> list[Command]:
        commands = []
        available = {entry.name for entry in self.root.iterdir()}
        for kind in ORDER:
            if kind + ".json" not in available:
                continue
            incoming = self.root / (kind + ".json")
            pending = self.pending / (kind + "-" + uuid.uuid4().hex + ".json")
            try:
                os.replace(incoming, pending)
            except FileNotFoundError:
                continue
            if pending.is_symlink() or not pending.is_file():
                raise ValueError("control command must be a regular file")
            rid = None
            try:
                with pending.open("rb") as file:
                    data = parse_command(file.read(LINE_LIMIT + 1))
                rid = data.pop("requestId", None)
                if not isinstance(rid, str) or not REQUEST_ID.fullmatch(rid):
                    raise ValueError("invalid request ID")
                if data.pop("kind", kind) != kind:
                    raise ValueError("command type and filename disagree")
                _validate(kind, data)
            except (ValueError, TypeError, RecursionError, OverflowError):
                self._reject(pending, kind, step, rid)
                continue
            command = Command(kind, rid, data, pending)
            digest = identity(rid)
            if digest in self.seen or (self.done / (digest + ".json")).exists():
                self.ack(command, step, "duplicate")
                continue
            self.seen.add(digest)
            commands.append(command)
        return commands

    def ack(self, cmd: Command, step: int, status: str = "applied", **fields) -> None:
        filename = identity(cmd.request_id)
        if status == "duplicate":
            # The original ID is already persisted. Keep the duplicate's archive
            # name short enough for deeply nested Windows run directories.
            filename = "duplicate-" + uuid.uuid4().hex
        os.replace(cmd.path, self.done / (filename + ".json"))
        self.telemetry.emit(step=step, requestId=cmd.request_id,
                            controlAck={"requestId": cmd.request_id, "kind": cmd.kind, "status": status}, **fields)
