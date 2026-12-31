"""Exercise the real parser and module entrypoint without downloading any weights."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]/"runtime"
sys.path.insert(0,str(ROOT))
from stelaxis_train.cli import arguments, isolation
from stelaxis_train.config import load_job, read_object, pack_digest


class JobCLI(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.data = self.root/"data"
        self.data.mkdir()
        self.cfg = dict(schemaVersion=3,mode="engine",modelPackId="anima",datasets=[dict(localPath=str(self.data))])
        self.assets = {"repo":str(self.data)}
        self.args = ["--config", str(self.root/"config.json"),"--assets", str(self.root/"assets.json"),
                     "--run-dir", str(self.root)]
        self.smoke = ["--run-id","fixture","--engine-id","stelaxis.training-engine","--probe-id","test-1"]
        self.save()

    def save(self):
        for key,value in (("config",self.cfg),("assets",self.assets)):
            (self.root/(key+".json")).write_text(json.dumps(value),encoding="utf8")

    def launch(self,mode,rc):
        cmd = [sys.executable,"-B","-X","utf8","-m","stelaxis_train.cli",mode,*self.args]
        if mode=="smoke":
            cmd.extend(self.smoke)
        env = {k:v for k,v in os.environ.items() if k in ("PATH","SYSTEMROOT","TEMP","TMP","SystemRoot","Path")}
        result = subprocess.run(cmd,cwd=ROOT,stdin=subprocess.DEVNULL,env=env,capture_output=True,
                                encoding="utf8",timeout=90,check=False)
        self.assertEqual(result.returncode,rc,result.stderr[-256:])
        line, = result.stdout.strip().splitlines()
        self.assertNotIn(str(self.root),line)
        return json.loads(line.split(" ",1)[1])

    def test_inspect_rejects_an_empty_model_without_loading_user_code(self):
        (self.data/"adapter.py").write_text("raise AssertionError",encoding="utf8")
        report = self.launch("inspect",0)
        self.assertFalse(report["can_train"])
        self.assertFalse(report["proves_training_pass"])

    def test_offline_switches_survive_secret_removal_and_restore_on_failure(self):
        switches = ("HF_HUB_OFFLINE", "HF_HUB_DISABLE_TELEMETRY", "HF_HUB_DISABLE_IMPLICIT_TOKEN",
                    "TRANSFORMERS_OFFLINE", "TOKENIZERS_PARALLELISM")
        inherited = dict.fromkeys(switches, "0")
        inherited["HF_TOKEN"] = "fixture"
        with patch.dict(os.environ, inherited):
            with self.assertRaisesRegex(RuntimeError, "fixture failure"):
                with isolation():
                    self.assertNotIn("HF_TOKEN", os.environ)
                    self.assertEqual([os.environ[name] for name in switches], ["1", "1", "1", "1", "false"])
                    raise RuntimeError("fixture failure")
            self.assertEqual({key: os.environ[key] for key in inherited}, inherited)

    def test_real_exit_on_missing_proof_without_touching_output(self):
        for mode in ("run","smoke"):
            record = self.launch(mode,1)
            self.assertFalse((self.root/"control").exists())
            self.assertFalse((self.root/"output").exists())
            self.assertIn(record["status"], ("failed","error"))
            if mode=="smoke":
                self.assertEqual((record["executedSteps"],record["probeId"]),(0,"test-1"))

    def test_approval_drift_and_ambiguous_input(self):
        (self.root/"provenance.json").write_text("{}",encoding="utf8")
        args = arguments(["smoke",*self.args,*self.smoke])
        expected = pack_digest(ROOT/"stelaxis_train/model_packs/builtin/anima")
        host = dict(mode="engine",runId="fixture",runtimePackSha256=expected)
        (self.root/"_host_config.json").write_text(json.dumps(host),encoding="utf8")
        self.assertEqual(load_job(args).pack_digest,expected)
        for change in ({"runId":"another"},{"runtimePackSha256":"0"*64}):
            (self.root/"_host_config.json").write_text(json.dumps(host|change),encoding="utf8")
            with self.assertRaises(ValueError):
                load_job(args)
        for text in ('{"a":1,"a":2}','{"a":1e600}','{"constructor":42}','{"__proto__":{}}'):
            (self.root/"config.json").write_text(text,encoding="utf8")
            with self.assertRaises(ValueError):
                read_object(self.root/"config.json")

    def test_reject_foreign_dataset_ambiguous_resume_or_user_hooks(self):
        args = arguments(["run",*self.args])
        (self.root/"provenance.json").write_text("{}",encoding="utf8")
        original = self.cfg
        for patch in ({"datasets":[{"localPath":str(self.root.parent)}]}, {"hooks":[{"script":"unexpected"}]},
                      {"resumeStatePath":"resume","initWeightsPath":"init"}, {"steps":0}, {"optimizer":{"lr":-1}},
                      {"modelPackId":"../../outside"},{"assets":[{"role":"repo"}]}):
            self.cfg = original|patch
            self.save()
            with self.assertRaises(ValueError):
                load_job(args)

    def test_custom_adapter_supports_video_edit_modalities_and_custom_families(self):
        from stelaxis_train.model_packs.sources import registered_family, resolve_source, inspect
        self.assertEqual(registered_family("wan_video", "video", "adapter"), "wan_video")
        self.assertEqual(registered_family("flux_edit", "edit", "adapter"), "flux_edit")
        self.assertEqual(registered_family("custom_dit", "image", "adapter"), "custom_dit")
        with self.assertRaises(ValueError):
            registered_family("wan_video", "video", "catalog")
        with self.assertRaises(ValueError):
            registered_family("wan_video", "video", "declarative")
        with self.assertRaises(ValueError):
            registered_family("wan_video", "audio", "adapter")
        weights = self.data / "model.safetensors"
        weights.write_bytes(b"custom-fixture")
        src = resolve_source("wan_video", {"repo": str(self.data)}, modality="video", execution="adapter")
        initial = inspect(src)
        self.assertEqual((initial["family"], initial["train_gate"]), ("wan_video", "require_manual_confirmation"))
        decision = {
            "schemaVersion": 1, "accepted": True, "family": "wan_video",
            "artifactSha256": initial["artifactSha256"], "variant": "v2_custom", "source": "custom fixture",
        }
        confirmed = inspect(src, decision)
        self.assertTrue(confirmed["confirmed"])
        self.assertEqual(confirmed["variant"], "v2_custom")
