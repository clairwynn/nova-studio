"""Independent library loads: compare residuals, not just presence of files."""
from copy import deepcopy
import os
from pathlib import Path
import sys
import tempfile
import unittest

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
sys.path.insert(0, str(Path(__file__).resolve().parents[2]/"runtime"))
import torch
from torch import nn

from stelaxis_train.checkpoints.interchange import export_lora, restore_lora
from stelaxis_train.networks import inject
from stelaxis_train.training_options import prepare


class Source:
    def __next__(self):
        raise AssertionError("no batch needed")
    def state_dict(self):
        return {}
    def load_state_dict(self,state):
        pass

class AdapterFormat(unittest.TestCase):
    def test_native_weight_initialization_preserves_alpha_and_block_scaling(self):
        from stelaxis_train.checkpoints import _export, load_initial
        from stelaxis_train.checkpoints.interchange import restore_native
        cfg = prepare(dict(network=dict(type="locon", linearDim=2, linearAlpha=6, convDim=2, convAlpha=4,
                                        blockWeights={"conv": 0.25})), Source())
        model = nn.Module()
        model.linear = nn.Linear(4, 3)
        model.conv = nn.Conv2d(2, 3, 3, padding=1)
        target = deepcopy(model)
        net = inject(model, ["linear", "conv"], cfg["network"])
        fresh = inject(target, ["linear", "conv"], {**cfg["network"], "linearAlpha": 2,
                                                   "convAlpha": 2, "blockWeights": {}})
        with torch.no_grad():
            for mod in net.adapters.values():
                mod.lora_B.weight.normal_()
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp).resolve() / "init.safetensors"
            _export(file, net, cfg, 1)
            load_initial(file, fresh)
        for name, x in [("linear", torch.randn(2, 4)), ("conv", torch.randn(2, 2, 4, 4))]:
            torch.testing.assert_close(net.adapters[name](x), fresh.adapters[name](x))
        before = {k: v.clone() for k, v in fresh.state().items()}
        for raw in ('{}', '{"conv":0,"linear":1}', '{"conv":1,"linear":1,"linear":2}',
                    '{"conv":true,"linear":1}', '{"conv":1,"linear":1e999}'):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                restore_native(net.state(), fresh, raw)
            self.assertTrue(all(torch.equal(before[k], v) for k, v in fresh.state().items()))

    def test_kohya_roundtrip_with_convolution_and_block_weight(self):
        from safetensors import safe_open
        from stelaxis_train.checkpoints import _export, load_initial
        from stelaxis_train.model_packs.builtin.krea2 import Pack
        from stelaxis_train.model_packs.base import TrainModules, Components

        net = nn.Module()
        net.proj = nn.Conv2d(2, 3, 3, padding=1)
        net.grouped = nn.Conv2d(2, 2, 1, groups=2)
        net.transformer_blocks = nn.ModuleList([nn.Module()])
        net.transformer_blocks[0].attn = nn.Module()
        net.transformer_blocks[0].attn.to_q = nn.Linear(4, 2)
        enc = nn.Module()
        enc.q_proj = nn.Linear(4, 2)
        model = TrainModules(net, enc, True)
        pristine = deepcopy(model)
        modules = Components(model, None, nn.Identity(), {})
        targets = Pack().target_linear_modules(modules, include_convolutions=True)
        self.assertIn("transformer.proj", targets)
        self.assertNotIn("transformer.grouped", targets)
        self.assertNotIn("transformer.proj", Pack().target_linear_modules(modules))
        cfg = prepare({"network": {"type":"locon", "linearDim":1, "linearAlpha":2,
                                   "convDim":2, "convAlpha":6, "trainTextEncoder":True,
                                   "blockWeights":{"transformer.proj":0.25}},
                       "outputFormat":"kohya", "saving":{"metadata":{"creator":"test"}}}, Source())
        network = inject(model, targets, cfg["network"])
        with torch.no_grad():
            for mod in network.adapters.values():
                mod.lora_B.weight.normal_()
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp).resolve() / "renamed.safetensors"
            _export(file, network, cfg, 4)
            with safe_open(str(file), framework="pt") as reader:
                self.assertEqual(reader.metadata()["creator"], "test")
                self.assertIn("lora_te_q_proj.lora_up.weight", reader.keys())
                self.assertIn("lora_unet_transformer_blocks_0_attn_to_q.lora_down.weight", reader.keys())
                self.assertEqual(reader.get_tensor("lora_unet_proj.alpha").item(), 6)
                self.assertEqual(tuple(reader.get_tensor("lora_unet_proj.lora_down.weight").shape), (2,2,3,3))
            fresh = inject(pristine, targets, {**cfg["network"], "convAlpha":2, "blockWeights":{}})
            load_initial(file, fresh)
            for name, mod in network.adapters.items():
                x = torch.randn(2,2,5,5) if isinstance(mod.base, nn.Conv2d) else torch.randn(2,4)
                torch.testing.assert_close(mod(x), fresh.adapters[name](x))

    def test_component_loads_match_native_residuals(self):
        from diffusers import Krea2Transformer2DModel
        from peft import PeftModel
        from stelaxis_train.model_packs.builtin.krea2 import Pack
        from stelaxis_train.model_packs.base import TrainModules, Components

        torch.set_num_threads(1)
        torch.manual_seed(73)
        model = Krea2Transformer2DModel(
            num_layers=1, attention_head_dim=16, num_attention_heads=2, num_key_value_heads=1,
            intermediate_size=64, timestep_embed_dim=16, text_hidden_dim=32, text_num_attention_heads=2,
            text_num_key_value_heads=1, text_intermediate_size=64, num_layerwise_text_blocks=1,
            num_refiner_text_blocks=1, axes_dims_rope=(4,6,6))
        native = TrainModules(model,nn.Identity())
        base = deepcopy(model)
        targets = Pack().target_linear_modules(Components(native,None,nn.Identity(),{}))
        cfg = prepare(dict(network=dict(type="lora",linearDim=2,linearAlpha=6,blockWeights={targets[0]:0.125})),Source())
        network = inject(native, targets, cfg["network"])
        native.eval()
        with torch.no_grad():
            for adapter in network.adapters.values():
                adapter.lora_B.weight.normal_(mean=0.,std=0.2)
        with tempfile.TemporaryDirectory() as root:
            output = Path(root)/"adapters"
            export_lora(output,network,torch.float32,1,{"creator": "local"})
            from safetensors import safe_open
            for file in (output/"pytorch_lora_weights.safetensors", output/"transformer"/"adapter_model.safetensors"):
                with safe_open(str(file), framework="pt") as reader:
                    self.assertEqual(reader.metadata()["creator"], "local")
            peft = PeftModel.from_pretrained(deepcopy(base),str(output/"transformer"),local_files_only=True)
            library = deepcopy(base)
            library.load_lora_adapter(str(output),weight_name="pytorch_lora_weights.safetensors",
                                      prefix="transformer", local_files_only=True)
            library.eval()
            restored = TrainModules(deepcopy(base),nn.Identity())
            fresh = inject(restored,targets,cfg["network"])
            restore_lora(output/"pytorch_lora_weights.safetensors",fresh)
            restored.eval()
            from stelaxis_train.checkpoints import load_initial
            staged = Path(root) / "init.safetensors"
            staged.write_bytes((output/"pytorch_lora_weights.safetensors").read_bytes())
            renamed = TrainModules(deepcopy(base), nn.Identity())
            load_initial(staged, inject(renamed, targets, cfg["network"]))
            renamed.eval()
            with torch.no_grad():
                for key,adapter in network.adapters.items():
                    name = key.split(".",1)[1]
                    values = torch.randn(4,adapter.base.in_features)
                    expected = adapter(values)
                    self.assertFalse(torch.equal(expected, adapter.base(values)))
                    for check in (peft.get_base_model(), library, restored.transformer, renamed.transformer):
                        actual = check.get_submodule(name)(values)
                        torch.testing.assert_close(actual,expected,atol=2e-6,rtol=2e-5)
