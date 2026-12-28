"""End-to-end tests of reduced real architectures, separate from production recognition."""
from __future__ import annotations
import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                  OMP_NUM_THREADS="1", MKL_NUM_THREADS="1", TOKENIZERS_PARALLELISM="false")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "runtime"))
import torch
from PIL import Image
from safetensors.torch import load_file
from stelaxis_train import cli
from stelaxis_train.model_packs import loading
from stelaxis_train.model_packs.sources import inspect, resolve_source
from stelaxis_train.data import ImageBatches
from family_fixture import build_repo, write_job, MossBackbone, MOSS


def run_worker(mode, root):
    opts = [mode, "--run-dir", str(root), "--config", str(root / "config.json"), "--assets", str(root / "assets.json")]
    if mode == "smoke":
        opts += ["--run-id","sample","--engine-id",cli.ENGINE,"--probe-id","probe-1"]
    args = cli.arguments(opts)
    job = cli.load_job(args)
    # The shipped production inspector must refuse these deliberately undersized weights.
    if inspect(resolve_source(job.family,job.assets))["can_train"]:
        raise AssertionError("fixture accidentally passed production policy")
    expected = job.decision["artifactSha256"]

    def fixture_gate(source, decision):
        if decision["source"] != "fixture-only" or source.fingerprint() != expected:
            raise ValueError("fixture identity changed")
        return {"artifactSha256":expected, "evidence":{"layout_variant":"test-directory"}}

    stream = io.StringIO()
    with (contextlib.redirect_stdout(stream), cli.isolation() as scratch,
          patch.object(loading, "authorize", fixture_gate),
          patch.object(loading, "MossBackbone", lambda: MossBackbone(**MOSS))):
        rc = cli.execute(args,job,scratch)
    events = [json.loads(s.split(" ",1)[1]) for s in stream.getvalue().splitlines()
              if s.startswith((cli.SMOKE, cli.TELEMETRY))]
    return rc, events


class SmallFamilies(unittest.TestCase):
    def run_family(self,family):
        torch.set_num_threads(1)
        self.assertFalse(torch.cuda.is_available(), "CPU-only fixtures")
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder).resolve()
            repo = build_repo(base, family)
            root = base/"direct"
            cfg = write_job(root,repo,family)
            # Reproduce the planned upload using only the synthetic local folder.
            from stelaxis_train.model_packs.sources import transfer_plan
            choices = json.loads((root/"assets.json").read_text())
            source = resolve_source(family, choices)
            decision = json.loads((root/"provenance.json").read_text())
            (repo/"transformer/notes.txt").write_text("not part of the model")
            (repo/"transformer/.env").write_text("not a model")
            with patch("stelaxis_train.model_packs.sources.classify_artifact",
                       return_value={"train_gate":"allow_auto","completeness":"complete"}):
                plan = transfer_plan(source, choices, decision)["transfer"]
            staged = base / "staged"
            for entry in plan["files"]:
                self.assertNotIn(Path(entry["localPath"]).name, {"notes.txt", ".env"})
                dest = staged / entry["relative"]
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(entry["localPath"], dest)
            copied = {role: str(staged / p) for role, p in plan["roots"].items()}
            self.assertEqual(resolve_source(family, copied).fingerprint(), decision["artifactSha256"])
            batches = ImageBatches(cfg)
            self.assertGreaterEqual(len({item.size for item in batches.items}), 2)
            self.assertEqual(batches.batches_per_epoch,3)
            control = root/"control"
            control.mkdir()
            pause = control/"pause.json"
            pause.write_text('{"requestId":"test-pause"}',encoding="utf8")
            rc, probe = run_worker("smoke",root)
            self.assertEqual(rc,0)
            self.assertEqual(len(probe),1)
            for key, value in dict(forwardSteps=2, backwardSteps=2, optimizerSteps=1, cuda=False,
                                   savedCheckpoints=0, startStep=0, endStep=1).items():
                self.assertEqual(probe[0][key],value)
            self.assertNotIn("peakVramGb",probe[0])
            self.assertGreater(probe[0]["gradNorm"],0)
            self.assertGreater(probe[0]["maxUpdateRatio"],0)
            self.assertEqual(list(control.iterdir()),[pause])
            self.assertFalse((root/"output").exists())
            self.assertFalse((root/"cache").exists())
            pause.unlink()
            rc, full = run_worker("run",root)
            self.assertEqual((rc, full[-1]["step"], full[-1]["status"]), (0,3,"completed"))
            self.assertTrue(any((root/"cache").rglob("*.safetensors")))
            preview, = (root/"output/samples").glob("*.png")
            with Image.open(preview) as img:
                self.assertEqual(img.size,(64,64))
                img.verify()
            half = base/"partial"
            write_job(half,repo,family)
            (half/"control").mkdir()
            (half/"control/pause.json").write_text('{"requestId":"pause-1"}',encoding="utf8")
            rc, first = run_worker("run",half)
            self.assertEqual((rc, first[-1]["step"], first[-1]["status"]), (75,1,"paused"))
            state, = (half/"output/state").iterdir()
            last = base/"resume"
            second = write_job(last,repo,family)
            shutil.copytree(state,last/"resume")
            second["resumeStatePath"] = str(last/"resume")
            (last/"config.json").write_text(json.dumps(second),encoding="utf8")
            rc, resumed = run_worker("run", last)
            self.assertEqual((rc,resumed[-1]["step"],resumed[-1]["status"]),(0,3,"completed"))
            self.assertEqual([e["loss"] for e in full if "loss" in e],
                             [e["loss"] for e in first + resumed if "loss" in e])
            def weights(folder):
                f, = (folder/"output").glob("*.safetensors")
                return load_file(f)
            a,b = weights(root), weights(last)
            self.assertEqual(a.keys(), b.keys())
            self.assertTrue(a and all(torch.equal(x,b[k]) for k,x in a.items()))
            self.assertTrue(any(not torch.equal(a[k],x) for k,x in weights(half).items()))
            print(json.dumps(dict(family=family, steps=3, trainables=len(a), exact_resume=True,
                                  buckets=len({i.size for i in batches.items}), probe=probe[0])),flush=True)

    def test_krea(self):
        self.run_family("krea2")

    def test_moss(self):
        self.run_family("moss_image")

    def test_anima(self):
        self.run_family("anima")
