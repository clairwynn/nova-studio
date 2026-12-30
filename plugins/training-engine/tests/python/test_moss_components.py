"""Isolated original-component selection and portable manifest coverage."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "runtime"))
import torch
from stelaxis_train.model_packs.sources import resolve_source, required_directories, transfer_plan
from stelaxis_train.model_packs.moss_components import vae_weights
from stelaxis_train.model_packs.inspection.classifier import _result
from stelaxis_train.model_packs.inspection.inventory import Catalog


class MossComponents(unittest.TestCase):
    def test_detects_native_keys_without_a_filename_heuristic(self):
        c = Catalog(True, True)
        c.weights["vae"] = {"encoder.down.0.block.0.conv1.weight": object()}
        c.weights["text_encoder"] = {"model.language_model.embed_tokens.weight": object()}
        evidence = _result("full_pipeline_dir", "moss_image", "allow_auto", [], c=c)["evidence"]
        self.assertTrue(evidence["moss_original_vae"])
        self.assertTrue(evidence["moss_text_only"])
        other = _result("full_pipeline_dir", "krea2", "allow_auto", [], c=c)["evidence"]
        self.assertFalse(other["moss_text_only"])
        self.assertFalse(other["moss_original_vae"])

    def test_local_companion_joins_proof_and_transfer_with_its_own_role(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            assets = {role:root / (role + ".safetensors") for role in ("transformer", "text_encoder", "vae")}
            for path in assets.values():
                path.write_bytes(b"bound weight")
            assets["tokenizer"] = root / "tokenizer"
            assets["tokenizer"].mkdir()
            source = resolve_source("moss_image", assets)
            evidence = {"moss_original_vae": True, "moss_text_only": True}
            self.assertEqual(required_directories(source, "split_qkv", evidence), ["text_encoder"])
            config = root / "config.json"
            config.write_bytes(b"{}")
            self.assertEqual(required_directories(source, "split_qkv", evidence), [])
            digest = source.fingerprint()
            report = {"train_gate": "allow_auto", "can_train": True, "completeness": "complete",
                      "evidence": {**evidence, "weight_files": 3}}
            decision = dict(schemaVersion=1, accepted=True, family="moss_image", artifactSha256=digest,
                            variant="base", source="synthetic")
            with patch("stelaxis_train.model_packs.sources.classify_artifact", return_value=report):
                inventory = transfer_plan(source, assets, decision)["transfer"]
            relative = [item["relative"] for item in inventory["files"]]
            self.assertIn("text_encoder/config.json", relative)
            self.assertNotIn("vae/config.json", relative)
            config.write_bytes(b"{ }")
            self.assertNotEqual(source.fingerprint(), digest)

    def test_vae_converts_original_convolution_and_attention_keys(self):
        matrix = torch.ones(4, 3, 1, 1)
        state = vae_weights([("decoder.up.3.block.0.nin_shortcut.weight", matrix),
                             ("encoder.mid.attn_1.q.weight", matrix)])
        self.assertIs(state["decoder.up_blocks.0.resnets.0.conv_shortcut.weight"], matrix)
        self.assertEqual(state["encoder.mid_block.attentions.0.to_q.weight"].shape, (4, 3))
        with self.assertRaisesRegex(ValueError, "duplicate"):
            vae_weights([("encoder.quant_conv.weight", matrix), ("quant_conv.weight", matrix)])
