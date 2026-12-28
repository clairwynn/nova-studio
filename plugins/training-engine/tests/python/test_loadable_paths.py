"""Production loader inputs must be available before a model can be confirmed."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "runtime"))
from stelaxis_train.model_packs.sources import inspect, required_directories, resolve_source


class LocalComponents(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.assets = {}
        for slot in ("text_encoder", "vae", "tokenizer", "scheduler"):
            target = self.root / slot
            target.mkdir()
            self.assets[slot] = target
            if slot in ("text_encoder", "vae"):
                (target / "config.json").write_text("{}", encoding="utf-8")
        self.primary = self.root / "part1.safetensors"
        self.primary.write_bytes(b"sample one")
        self.assets["transformer"] = self.primary

    def test_excludes_a_claim_that_would_omit_a_weight_from_transport(self):
        source = resolve_source("moss_image", self.assets)
        report = {"train_gate": "require_manual_confirmation", "completeness": "complete",
                  "evidence": {"weight_files": 2}}
        with patch("stelaxis_train.model_packs.sources.classify_artifact", return_value=report):
            rejected = inspect(source)
        self.assertEqual(rejected["reason_codes"], ["WEIGHTS_NOT_IN_TRANSFER"])
        self.assertFalse(rejected["can_train"])
        self.assertNotIn("artifactSha256", rejected)
        (self.root / "vae" / "model.safetensors").write_bytes(b"second")
        with patch("stelaxis_train.model_packs.sources.classify_artifact", return_value=report):
            self.assertIn("artifactSha256", inspect(source))

    def test_unrelated_backup_does_not_get_hashed_or_transferred(self):
        main = self.root / "transformer"
        backup = main / "old"
        backup.mkdir(parents=True)
        (main / "model.safetensors").write_bytes(b"chosen")
        other = backup / "model.safetensors"
        other.write_bytes(b"private")
        (backup / "config.json").write_bytes(b"{}")
        source = resolve_source("krea2", {"repo": self.root})
        before = source.fingerprint()
        other.write_bytes(b"different")
        seen = {}
        self.assertEqual(source.fingerprint(seen), before)
        self.assertIn(main / "model.safetensors", seen)
        self.assertNotIn(other, seen)
        self.assertFalse(any(backup in item.parents for item in seen))

    def test_alias_folders_use_the_same_files_for_hash_and_loading(self):
        for name in ("unet", "llm_adapter", "t5_tokenizer"):
            (self.root / name).mkdir()
            (self.root / name / "config.json").write_bytes(b"{}")
        source = resolve_source("anima", {"repo": self.root})
        self.assertEqual(source.location("transformer"), self.root / "unet")
        self.assertEqual(source.location("text_conditioner"), self.root / "llm_adapter")
        self.assertEqual(required_directories(source, "diffusers"), [])
        expected = source.fingerprint()
        (self.root / "llm_adapter" / "config.json").write_bytes(b"{} ")
        self.assertNotEqual(source.fingerprint(), expected)
        (self.root / "transformer").mkdir()
        with self.assertRaisesRegex(ValueError, "ambiguous model component"):
            source.fingerprint()

    def test_missing_config_stops_before_reading_the_checkpoint(self):
        (self.root / "vae" / "config.json").unlink()
        self.assets["text_encoder"] = self.primary
        for family in ("krea2", "moss_image"):
            source = resolve_source(family, self.assets)
            report = {"train_gate": "require_manual_confirmation", "completeness": "complete"}
            with patch("stelaxis_train.model_packs.sources.classify_artifact", return_value=report):
                result = inspect(source)
            self.assertEqual(result["train_gate"], "block_missing_components")
            self.assertEqual(result["missing_components"], ["vae", "text_encoder"])
            self.assertNotIn("artifactSha256", result)
            self.assertFalse(result["can_train"])

    def test_anima_embedded_and_separate_conditioners(self):
        self.assets["t5_tokenizer"] = self.root / "tokenizer"
        source = resolve_source("anima", self.assets)
        self.assertEqual(required_directories(source, "comfy_embedded_llm_adapter"), [])
        self.assertEqual(required_directories(source, "diffusers"), ["transformer", "text_conditioner"])
        for role in ("transformer", "llm_adapter"):
            folder = self.root / role
            folder.mkdir()
            (folder / "config.json").write_text("{}", encoding="utf-8")
            self.assets[role] = folder
        self.assertEqual(required_directories(resolve_source("anima", self.assets), "diffusers"), [])
        self.assets["text_conditioner"] = self.root / "llm_adapter"
        with self.assertRaisesRegex(ValueError, "duplicate component role"):
            resolve_source("anima", self.assets)

    def test_shard_selection_binds_its_peers_and_companion_configs(self):
        second = self.root / "part2.safetensors"
        second.write_bytes(b"sample two")
        index = self.root / "model.safetensors.index.json"
        index.write_text(json.dumps({"weight_map": {"a": self.primary.name, "b": second.name}}), encoding="utf-8")
        for target in self.primary, index:
            self.assets["transformer"] = target
            source = resolve_source("moss_image", self.assets)
            self.assertEqual(required_directories(source, "native"), [])
            before = source.fingerprint()
            second.write_bytes(second.read_bytes() + b"x")
            after = source.fingerprint()
            self.assertNotEqual(after, before)
            with (self.root / "vae" / "config.json").open("a", encoding="utf-8") as config:
                config.write(" ")
            self.assertNotEqual(source.fingerprint(), after)
