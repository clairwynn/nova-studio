"""Structural decisions on symbolic tensors. No gigabyte payloads, GPU or user data."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "runtime"))
from stelaxis_train.model_packs.inspection.classifier import _classify
from stelaxis_train.model_packs.inspection.formats import Rejected, Tensor
from stelaxis_train.model_packs.inspection.inventory import Catalog


def shapes(**kwargs) -> dict[str, Tensor]:
    return {key: Tensor("BF16", dims) for key, dims in kwargs.items()}


def moss(fused: bool) -> dict:
    keys = {
        "video_embedder.weight": (3072, 128),
        "shared_block_modulation.weight": (18432, 3072),
        "text_embedder.proj.weight": (3072, 4096),
        "final_linear_video.weight": (128, 3072),
    }
    for i in range(42):
        prefix = f"layers.{i}."
        for name in ("norm1", "norm2", "q_norm", "k_norm"):
            keys[prefix + name + ".weight"] = (3072,) if name.startswith("norm") else (128,)
        keys[prefix + "proj.ffn_up_gate.weight"] = (16384, 3072)
        keys[prefix + "proj.ffn_down.weight"] = (3072, 8192)
        keys[prefix + "proj.o.weight"] = (3072, 3072)
        if fused:
            keys[prefix + "proj.qkv.weight"] = (9216, 3072)
        else:
            for letter in "qkv":
                keys[prefix + f"proj.{letter}.weight"] = (3072, 3072)
    return shapes(**keys)


def krea() -> dict:
    keys = {"first.weight": (6144, 64), "last.linear.weight": (64, 6144), "txtfusion.projector.weight": (1, 12)}
    for name in ("refiner_blocks", "layerwise_blocks"):
        for j in range(2):
            keys[f"txtfusion.{name}.{j}.prenorm.scale"] = (2560,)
    for i in range(28):
        prefix = f"blocks.{i}."
        for name in ("wq", "wk", "wv", "wo", "gate"):
            keys[prefix + f"attn.{name}.weight"] = (1536 if name in ("wk", "wv") else 6144, 6144)
        keys[prefix + "mlp.gate.weight"] = (16384, 6144)
        keys[prefix + "mlp.up.weight"] = (16384, 6144)
        keys[prefix + "mlp.down.weight"] = (6144, 16384)
        keys[prefix + "prenorm.scale"] = (6144,)
    return shapes(**keys)


def anima() -> dict:
    keys = {"net.x_embedder.proj.1.weight": (2048, 68), "net.final_layer.linear.weight": (64, 2048),
            "net.llm_adapter.embed.weight": (32128, 1024), "net.llm_adapter.out_proj.weight": (1024, 1024)}
    for i in range(6):
        keys[f"net.llm_adapter.blocks.{i}.cross_attn.q_proj.weight"] = (1024, 1024)
    for i in range(28):
        prefix = f"net.blocks.{i}."
        for name in ("q", "k", "v", "output"):
            keys[prefix + f"self_attn.{name}_proj.weight"] = (2048, 2048)
        for name in ("k", "v"):
            keys[prefix + f"cross_attn.{name}_proj.weight"] = (2048, 1024)
        keys[prefix + "mlp.layer1.weight"] = (8192, 2048)
        keys[prefix + "mlp.layer2.weight"] = (2048, 8192)
    return shapes(**keys)


def symbolic(family: str, *, fused=False) -> Catalog:
    """Construct an inventory at the boundary after physical header checks."""
    c = Catalog(strict=True, directory=True, files=3)
    c.weights["transformer"] = {"moss_image": lambda: moss(fused), "anima": anima, "krea2": krea}[family]()
    cls, width, layers = {"moss_image": ("qwen3_5", 4096, 32), "krea2": ("qwen3_vl", 2560, 36),
                          "anima": ("qwen3", 1024, 28)}[family]
    c.put("text_encoder", {"model_type": cls, "hidden_size": width, "num_hidden_layers": layers})
    c.put("tokenizer", {"tokenizer_class": "Qwen2Tokenizer"})
    c.put("scheduler", {"_class_name": "MOSSImageScheduler" if family == "moss_image" else
                        "FlowMatchEulerDiscreteScheduler", "num_train_timesteps": 1000})
    c.token_data.add("tokenizer")
    encoder = {"embed_tokens.weight": (248320 if family == "moss_image" else 151936, width)}
    for i in range(layers):
        if family == "moss_image" and (i + 1) % 4:
            encoder[f"layers.{i}.linear_attn.A_log"] = (32,)
        else:
            for letter in "qkv":
                encoder[f"layers.{i}.self_attn.{letter}_proj.weight"] = (width, width)
    if family == "moss_image":
        c.chat = True
        vae = {"bn.running_mean": (128,), "bn.running_var": (128,), "encoder.conv_out.bias": (64,),
               "decoder.conv_in.weight": (512, 32, 3, 3)}
    else:
        vae = {"encoder.conv_in.weight": (96, 3, 3, 3, 3), "decoder.conv_in.weight": (384, 16, 3, 3, 3),
               "post_quant_conv.weight": (16, 16, 1, 1, 1)}
    if family == "anima":
        for letter in "qk":
            encoder[f"layers.0.self_attn.{letter}_norm.weight"] = (128,)
        c.put("t5_tokenizer", {"tokenizer_class": "T5Tokenizer"})
        c.token_data.add("t5_tokenizer")
    c.weights["text_encoder"] = shapes(**encoder)
    c.weights["vae"] = shapes(**vae)
    return c


class FamilyDecisions(unittest.TestCase):
    def test_strict_structural_success_requires_provenance(self):
        for family, name in (("moss_image", "base"), ("krea2", "raw"), ("anima", "base")):
            with self.subTest(family=family):
                c = symbolic(family)
                c.metadata.append({"variant": name})
                result = _classify(c, family, name)
                self.assertEqual(result["train_gate"], "allow_auto")
                self.assertTrue(result["can_train"])
                self.assertFalse(result["proves_training_pass"])
                self.assertEqual(_classify(c, family, None)["train_gate"], "require_manual_confirmation")
                c.strict = False
                self.assertFalse(_classify(c, family, name)["can_train"])

    def test_derivative_warnings_and_unknowns(self):
        for family, name in (("moss_image", "sft"), ("moss_image", "fp16_healed"), ("anima", "aesthetic"),
                             ("anima", "preview")):
            with self.subTest(family=family, variant=name):
                c = symbolic(family, fused=True)
                result = _classify(c, family, name)
                self.assertEqual(result["variant"], name)
                self.assertEqual(result["train_gate"], "allow_with_warning")
                self.assertFalse(result["can_train"])
                c.metadata.append({"variant": "custom-merge"})
                self.assertEqual(_classify(c, family, None)["train_gate"], "require_manual_confirmation")

    def test_parentage_tags_are_not_base_variant_claims(self):
        for family, version in (("krea2", "raw"), ("anima", "aesthetic"), ("moss_image", "sft")):
            for tag, origin in (("custom-merge", "merge"), ("fine-tune", "finetune")):
                c = symbolic(family)
                c.metadata.extend([{"variant": tag}, {"model_variant": version}])
                self.assertEqual(_classify(c, family, None)["train_gate"], "require_manual_confirmation")
                self.assertTrue(_classify(c, family, version, origin)["train_gate"].startswith("allow_"))
                with self.assertRaisesRegex(Rejected, "CONFLICTING_VARIANT_CLAIMS"):
                    _classify(c, family, version, "original")
                c.metadata.append({"variant": "turbo"})
                with self.assertRaisesRegex(Rejected, "CONFLICTING_VARIANT_CLAIMS"):
                    _classify(c, family, version, origin)

    def test_conflicting_or_untrusted_labels(self):
        c = symbolic("krea2")
        c.put("pipeline", {"is_distilled": False})
        c.metadata.append({"variant": "turbo"})
        with self.assertRaisesRegex(Rejected, "CONFLICTING_VARIANT_CLAIMS"):
            _classify(c, "krea2", "raw")
        c.metadata.clear()
        c.config("pipeline")["is_distilled"] = True
        self.assertEqual(_classify(c, "krea2", None)["train_gate"], "block_distilled_or_quantized")
        c.config("pipeline")["is_distilled"] = "unknown"
        with self.assertRaisesRegex(Rejected, "INVALID_DISTILLATION_FLAG"):
            _classify(c, "krea2", None)

    def test_modular_export_descriptors(self):
        c = symbolic("anima")
        pipe = {"_class_name": "AnimaModularPipeline"}
        for slot, kind in (("transformer", "CosmosTransformer3DModel"),
                           ("vae", "AutoencoderKLQwenImage"), ("text_conditioner", "AnimaTextConditioner")):
            spec = ["diffusers", kind]
            pipe[slot] = [*spec, {"subfolder": slot, "type_hint": spec, "revision": None}]
        c.put("pipeline", pipe)
        self.assertTrue(_classify(c, "anima", "base")["can_train"])
        pipe["vae"][2]["type_hint"] = ["diffusers", "WrongVAE"]
        with self.assertRaises(Rejected):
            symbolic("anima").put("pipeline", pipe)

    def test_modular_layout_does_not_prove_base(self):
        c = symbolic("anima")
        c.put("pipeline", {"_class_name": "AnimaModularPipeline"})
        self.assertEqual(_classify(c, "anima", None)["variant"], "unknown_unverified")
        c.config("pipeline")["variant"] = "turbo"
        self.assertEqual(_classify(c, "anima", None)["train_gate"], "block_distilled_or_quantized")

    def test_mixed_family_and_wrong_requested_pack(self):
        c = symbolic("anima")
        self.assertEqual(_classify(c, "krea2", "base")["train_gate"], "block_incompatible")
        c.put("pipeline", {"_class_name": "MOSSImagePipeline"})
        with self.assertRaisesRegex(Rejected, "CONFLICTING_METADATA_AND_WEIGHTS"):
            _classify(c, None, None)

    def test_backbone_corruption_deep_in_model(self):
        c = symbolic("krea2")
        c.weights["transformer"]["blocks.25.attn.wk.weight"] = Tensor("BF16", (6144, 6144))
        with self.assertRaisesRegex(Rejected, "TRANSFORMER_SHAPE_OR_DTYPE_MISMATCH"):
            _classify(c, "krea2", "raw")
        c = symbolic("moss_image", fused=True)
        del c.weights["transformer"]["layers.12.proj.qkv.weight"]
        with self.assertRaisesRegex(Rejected, "MISSING_TRANSFORMER_TENSOR"):
            _classify(c, "moss_image", "base")

    def test_non_quantized_norm_and_packed_weights(self):
        c = symbolic("krea2")
        self.assertTrue(_classify(c, "krea2", "raw")["can_train"])
        c.weights["transformer"]["blocks.0.attn.wq.weight"] = Tensor("U8", (6144, 3072))
        self.assertEqual(_classify(c, "krea2", "raw")["train_gate"], "block_distilled_or_quantized")

    def test_invalid_components_and_dimensions(self):
        for family in ("moss_image", "krea2", "anima"):
            with self.subTest(family=family):
                c = symbolic(family)
                c.config("text_encoder")["hidden_size"] = "unknown"
                self.assertIn("TEXT_ENCODER_DIMENSION_MISMATCH", _classify(c, family, None)["reason_codes"])
                c = symbolic(family)
                c.config("text_encoder")["architectures"] = ["BertModel"]
                self.assertIn("TEXT_ENCODER_CLASS_MISMATCH", _classify(c, family, None)["reason_codes"])
                c = symbolic(family)
                c.token_data.clear()
                self.assertIn("tokenizer", _classify(c, family, None)["missing_components"])
                c = symbolic(family)
                c.tensors("text_encoder").clear()
                self.assertIn("text_encoder", _classify(c, family, None)["missing_components"])

    def test_prediction_is_not_a_free_label(self):
        for family in ("moss_image", "krea2", "anima"):
            c = symbolic(family)
            c.config("scheduler")["prediction_type"] = "epsilon"
            self.assertIn("PREDICTION_TYPE_MISMATCH", _classify(c, family, None)["reason_codes"])
            del c.configs["scheduler"]
            self.assertIn("scheduler", _classify(c, family, None)["missing_components"])


if __name__ == "__main__":
    unittest.main()
