"""Offline external packages only. Exercise real loading, authorization, batching and CPU updates."""
import hashlib
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch

import torch
from PIL import Image
from safetensors.torch import save_file

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "runtime"))
import stelaxis_train.config as config
import stelaxis_train.model_packs.builtin as builtin
from stelaxis_train.cli import arguments, training_inputs
from stelaxis_train.data.index import digest
from stelaxis_train.data.media import verified_samples
from stelaxis_train.data.media_contract import check_entry
from stelaxis_train.model_packs.sources import resolve_source
from stelaxis_train.trainer import train, smoke_one_step


def movie():
    """Two 4x2 uncompressed RGB frames in a QuickTime track, created entirely in memory."""
    def atom(name, data):
        return struct.pack(">I4s", len(data) + 8, name) + data

    def words(*values):
        return struct.pack(">" + "I" * len(values), *values)

    ftyp = atom(b"ftyp", b"qt  " + words(0) + b"qt  ")
    pixels = bytes([30, 20, 10] * 8 + [240, 210, 180] * 8)
    mdat = atom(b"mdat", pixels)
    matrix = words(65536, 0, 0, 0, 65536, 0, 0, 0, 1 << 30)
    mvhd = atom(b"mvhd", words(0, 0, 0, 1, 2, 65536, 1 << 24, 0, 0) + matrix + bytes(24) + words(2))
    tkhd = atom(b"tkhd", words(7, 0, 0, 1, 0, 2, 0, 0, 0, 0) + matrix + words(4 << 16, 2 << 16))
    mdhd = atom(b"mdhd", words(0, 0, 0, 1, 2, 0))
    hdlr = atom(b"hdlr", words(0) + b"mhlrvide" + bytes(13))
    desc = atom(b"raw ", bytes(6) + b"\0\1" + bytes(16) + struct.pack(">HH", 4, 2)
                + words(72 << 16, 72 << 16, 0) + b"\0\1" + bytes(32) + struct.pack(">Hh", 24, -1))
    stbl = atom(b"stbl", atom(b"stsd", words(0, 1) + desc) + atom(b"stts", words(0, 1, 2, 1))
                + atom(b"stsc", words(0, 1, 1, 2, 1)) + atom(b"stsz", words(0, 24, 2))
                + atom(b"stco", words(0, 1, len(ftyp) + 8)))
    dref = atom(b"dref", words(0, 1) + atom(b"url ", words(1)))
    minf = atom(b"minf", atom(b"vmhd", words(1, 0, 0)) + atom(b"dinf", dref) + stbl)
    return ftyp + mdat + atom(b"moov", mvhd + atom(b"trak", tkhd + atom(b"mdia", mdhd + hdlr + minf)))


ADAPTER = '''from pathlib import Path
import torch
from torch import nn
from PIL import Image
from safetensors.torch import load_file
from stelaxis_train.model_packs.base import BaseModelPack, Components, TrainModules
from stelaxis_train.data.index import digest

class Stream:
    def __init__(self, sample, repeats, cache):
        self.cursor = 0
        self.batches_per_epoch = repeats
        self.fingerprint = digest([sample.sha256, sample.peer_sha256, repeats])
        self.closed = False
        self.cache = cache
        self.sample = sample
    def state_dict(self): return {"position":self.cursor}
    def load_state_dict(self, data): self.cursor = data["position"]
    def close(self): self.closed = True
    def decode(self):
        row = self.sample
        if row.peer:
            with Image.open(row.path) as left, Image.open(row.peer) as right:
                colors = (left.getpixel((0,0)), right.getpixel((0,0)))
        else:
            movie = row.path.read_bytes()
            start = movie.index(b"mdat") + 4
            frames = torch.tensor(list(movie[start:start+48])).reshape(2, 2, 4, 3)
            colors = frames.float().mean((1,2)).tolist()
        return {"frames":torch.tensor(colors, dtype=torch.float32)/255}
    def __next__(self):
        self.cursor += 1
        row = self.cache.get("latents", self.fingerprint, self.decode) if self.cache else self.decode()
        return row["frames"], self.sample.caption

class Pack(BaseModelPack):
    pack_id = "external_KIND"
    modality = "KIND"
    def load_components(self, assets, cfg, *, decision=None, device="cpu"):
        projection = nn.Linear(3, 3, bias=False)
        projection.load_state_dict(load_file(assets["transformer"]))
        model = TrainModules(nn.Sequential(projection), nn.Identity())
        return Components(model, None, nn.Identity(), {}, binding=decision["artifactSha256"])
    def build_batches(self, cfg, samples, *, components):
        row, = samples
        return Stream(row, cfg["datasets"][row.group]["repeats"], components.cache)
    def batch_loss(self, model, batch, cfg, *, components):
        frames, text = batch
        assert text == "motion, synthetic"
        assert torch.all(frames[1] > frames[0])
        return (model.transformer(frames[:1]) - frames[1:]).square().mean()
    def eligible(self, name): return name == "0"
    def predict(self, latents, times, cond, components): raise NotImplementedError
    def encode_text(self, captions, components): raise NotImplementedError
'''


class ExternalMedia(unittest.TestCase):
    def fixture(self, kind):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        name = "test_" + kind
        family = "external_" + kind
        parent = root / "model_packs" / "builtin"
        folder = parent / name
        folder.mkdir(parents=True)
        data = root / "datasets"
        data.mkdir()
        if kind == "video":
            (data / "000000.mov").write_bytes(movie())
        else:
            Image.new("RGB", (4, 2), (30, 20, 10)).save(data / "000000_src.png")
            Image.new("RGB", (4, 2), (240, 210, 180)).save(data / "000000_tgt.png")
        (data / "000000.txt").write_text("motion, synthetic", encoding="utf-8")
        stamp = digest([[p.name, p.stat().st_size, hashlib.sha256(p.read_bytes()).hexdigest()]
                        for p in sorted(data.iterdir())])
        weights = root / "projection.safetensors"
        save_file({"weight": torch.eye(3)}, str(weights))
        assets = {"transformer": str(weights)}
        source = resolve_source(family, assets, modality=kind, execution="adapter")
        manifest = dict(id=name, family=family, modality=kind, execution="adapter", datasetAdapter="media-v1")
        (folder / "pack.json").write_text(json.dumps(manifest), encoding="utf-8")
        (folder / "adapter.py").write_text(ADAPTER.replace("KIND", kind), encoding="utf-8")
        host = dict(mode="engine", runtimePackSha256=config.pack_digest(folder), mediaDigests=[stamp])
        proof = dict(schemaVersion=1, accepted=True, variant="base", source="synthetic", family=family,
                     artifactSha256=source.fingerprint())
        cfg = dict(schemaVersion=3, mode="engine", modelPackId=name, steps=1, batchSize=1, gradAccum=1,
                   datasets=[dict(id="album", localPath=str(data), captionExt="txt", repeats=2)],
                   optimizer=dict(type="adamw", lr=0.001), seed=27, network=dict(linearDim=2, linearAlpha=2),
                   saving=dict(embedTagFrequency=True), caching=dict(cacheLatents=True, cacheLatentsToDisk=True))
        for key, value in (("config", cfg), ("assets", assets), ("_host_config", host), ("provenance", proof)):
            (root / (key + ".json")).write_text(json.dumps(value), encoding="utf-8")
        for binding in (patch.object(config, "BASE", root), patch.object(builtin, "__path__", [str(parent)])):
            binding.start()
            self.addCleanup(binding.stop)
        module = builtin.__name__ + "." + name
        for key in (module, module + ".adapter"):
            self.addCleanup(sys.modules.pop, key, None)
        args = arguments(["run", "--run-dir", str(root), "--config", str(root / "config.json"),
                          "--assets", str(root / "assets.json")])
        return root, args

    def test_real_cpu_probe_and_optimizer_use_video_and_pair_records(self):
        for kind in ("video", "edit"):
            with self.subTest(kind=kind):
                root, args = self.fixture(kind)
                job = config.load_job(args)
                inputs = training_inputs(job, "cpu", smoke=True)
                stream = inputs["batches"]
                self.assertEqual(stream.batches_per_epoch, 2)
                step = smoke_one_step(job.config, run_dir=root / "scratch", **inputs)
                self.assertEqual((step["optimizerSteps"], step["forwardSteps"], step["backwardSteps"]), (1, 1, 1))
                self.assertGreater(step["gradNorm"], 0)
                self.assertEqual(stream.cursor, 0)
                self.assertFalse((root / "output").exists() or (root / "cache").exists())
                stream.close()
                job = config.load_job(args)
                inputs = training_inputs(job, "cpu")
                self.assertIn("synthetic", job.config["saving"]["metadata"]["ss_tag_frequency"])
                result = train(job.config, run_dir=root, stream=io.StringIO(), **inputs)
                self.assertEqual(result.status, "completed")
                self.assertTrue(result.weights_path.is_file() and result.state_path.is_dir())
                self.assertTrue(any((root / "cache").rglob("*.safetensors")))
                inputs["batches"].close()

    def test_modified_media_or_missing_approval_stops_before_import(self):
        root, args = self.fixture("edit")
        job = config.load_job(args)
        (root / "datasets" / "000000_tgt.png").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "inventory"):
            training_inputs(job, "cpu")
        self.assertNotIn(builtin.__name__ + ".test_edit.adapter", sys.modules)
        (root / "_host_config.json").write_text("{}", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "approval"):
            config.load_job(args)

    def test_extra_files_and_unverified_methods_are_rejected(self):
        root, args = self.fixture("video")
        job = config.load_job(args)
        (root / "datasets" / "extra.env").write_bytes(b"unexpected")
        with self.assertRaisesRegex(ValueError, "filename"):
            verified_samples(job)
        for source in ("raise AssertionError", ADAPTER.replace("build_batches", "image_only"),
                       ADAPTER.replace('"KIND"', '"edit"'), ADAPTER.replace("*, components", "other")):
            with self.assertRaises(ValueError):
                check_entry(source.replace("KIND", "video").encode(), "external_video", "video")
