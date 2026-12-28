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


class AdapterFormat(unittest.TestCase):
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
        class Source:
            def __next__(self):
                raise AssertionError("no batch needed")
            def state_dict(self):
                return {}
            def load_state_dict(self,state):
                pass
        cfg = prepare(dict(network=dict(type="lora",linearDim=2,linearAlpha=6,blockWeights={targets[0]:0.125})),Source())
        network = inject(native, targets, cfg["network"])
        native.eval()
        with torch.no_grad():
            for adapter in network.adapters.values():
                adapter.lora_B.weight.normal_(mean=0.,std=0.2)
        with tempfile.TemporaryDirectory() as root:
            output = Path(root)/"adapters"
            export_lora(output,network,torch.float32,1)
            peft = PeftModel.from_pretrained(deepcopy(base),str(output/"transformer"),local_files_only=True)
            library = deepcopy(base)
            library.load_lora_adapter(str(output),weight_name="pytorch_lora_weights.safetensors",
                                      prefix="transformer", local_files_only=True)
            library.eval()
            restored = TrainModules(deepcopy(base),nn.Identity())
            fresh = inject(restored,targets,cfg["network"])
            restore_lora(output/"pytorch_lora_weights.safetensors",fresh)
            restored.eval()
            with torch.no_grad():
                for key,adapter in network.adapters.items():
                    name = key.split(".",1)[1]
                    values = torch.randn(4,adapter.base.in_features)
                    expected = adapter(values)
                    self.assertFalse(torch.equal(expected, adapter.base(values)))
                    for check in (peft.get_base_model(), library, restored.transformer):
                        actual = check.get_submodule(name)(values)
                        torch.testing.assert_close(actual,expected,atol=2e-6,rtol=2e-5)
