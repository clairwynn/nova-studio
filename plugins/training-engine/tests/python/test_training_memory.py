"""No GPU is required to verify quantized storage, gradient flow and cache isolation."""
import tempfile
from pathlib import Path
import unittest
from training_fixture import config, execute, torch
from torch import nn
from safetensors.torch import load_file

from stelaxis_train.memory import FrozenLinear, stage_linear_layers
from stelaxis_train.data.cache import TensorCache
from stelaxis_train.tensor_paths import native


class FrozenLayerTests(unittest.TestCase):
    def test_device_counters_distinguish_unavailable_and_real_zero(self):
        from unittest.mock import patch
        from types import SimpleNamespace
        from stelaxis_train.memory import device_metrics

        self.assertEqual(device_metrics(SimpleNamespace(device=torch.device("cpu"))), {})
        with patch.object(torch.cuda, "memory_allocated", return_value=2**30), \
                patch.object(torch.cuda, "utilization", side_effect=[0, ImportError(), 82]) as utilization:
            job = SimpleNamespace(device=torch.device("cuda"))
            self.assertEqual(device_metrics(job), {"gpuUtilPct": 0, "vramUsedGb": 1.0})
            self.assertEqual(device_metrics(job), {"vramUsedGb": 1.0})
            utilization.assert_called_once()
            job._next_util_check = 0.
            self.assertNotIn("gpuUtilPct", device_metrics(job))
            self.assertNotIn("gpuUtilPct", device_metrics(job))
            self.assertEqual(utilization.call_count, 2)
            job._next_util_check = 0.
            self.assertEqual(device_metrics(job)["gpuUtilPct"], 82)

    def test_packed_storage_and_exact_input_derivative(self):
        torch.manual_seed(410)
        layer = nn.Linear(23,15)
        for mode,limit in (("none",0.), ("int8",.005), ("fp8",.04), ("qfloat8",.04), ("nf4",.13)):
            for axis in ("tensor","row","channel"):
                with self.subTest(mode=mode,granularity=axis):
                    storage = FrozenLinear(layer,mode,axis,"cpu",True)
                    expected = layer.weight.detach()
                    decoded = storage.weight
                    error = float((decoded-expected).norm()/expected.norm())
                    self.assertLessEqual(error,limit)
                    self.assertEqual(list(storage.parameters()),[])
                    if mode=="nf4":
                        self.assertEqual(storage.codes.numel(),(expected.numel()+1)//2)
                    x = torch.randn(4,2,23,requires_grad=True)
                    y = storage(x)
                    gradient = torch.randn_like(y)
                    y.backward(gradient)
                    torch.testing.assert_close(x.grad,gradient @ decoded)
                    torch.testing.assert_close(y, nn.functional.linear(x.detach(),decoded,layer.bias))

    def test_swap_count_and_frozen_residency(self):
        model = nn.Module()
        model.layers = nn.ModuleList([nn.Sequential(nn.Linear(4,4)) for _ in range(3)])
        with self.assertRaises(ValueError):
            stage_linear_layers(model,{"blocksToSwap":4},"cpu")
        stage_linear_layers(model,{"blocksToSwap":1},"cpu")
        self.assertNotIsInstance(model.layers[1][0],FrozenLinear)
        self.assertIsInstance(model.layers[2][0],FrozenLinear)

    def test_compiled_tiny_update(self):
        cfg = config(2)
        cfg["runtime"]["torchCompile"] = True
        with tempfile.TemporaryDirectory() as root:
            result, model, _, stream = execute(Path(root),cfg)
            self.assertEqual(result.exit_code,0)
            self.assertEqual(len(stream.losses),2)
            self.assertGreater(stream.records[0]["layerHealth"]["maxUpdateRatio"],0)
            self.assertIsNotNone(model._compiled_call_impl)

    def test_fp8_export_and_exact_training_state(self):
        cfg = config(4)
        cfg["runtime"].update(savePrecision="fp8",attentionBackend="math")
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            result, _, _, whole = execute(root/"whole",cfg)
            weights = load_file(native(result.weights_path))
            self.assertTrue(weights and all(v.dtype==torch.float8_e4m3fn for v in weights.values()))
            paused,_,_,first = execute(root/"stop",cfg,{2:{"pause":{"requestId":"interrupt"}}})
            _,_,_,last = execute(root/"next",cfg|{"resumeStatePath":str(paused.state_path)})
            self.assertEqual(first.losses + last.losses,whole.losses)

    def test_cache_reopen_and_identity_isolation(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root)
            cache = TensorCache("one",path)
            first = cache.get("text",["caption"],lambda:{"z":torch.arange(5)})
            other = TensorCache("two",path).get("text",["caption"],lambda:{"z":torch.ones(5)})
            fresh = TensorCache("one",path).get("text",["caption"],lambda:self.fail("no encoder expected"))
            self.assertTrue(torch.equal(fresh["z"],first["z"]))
            self.assertFalse(torch.equal(fresh["z"],other["z"]))


class RemediationTests(unittest.TestCase):
    def test_only_aligned_block_projections_are_quantized(self):
        model = nn.Module()
        model.layers = nn.ModuleList([nn.Module()])
        block = model.layers[0]
        block.q = nn.Linear(32, 32)
        block.time_embedding = nn.Linear(32, 32)
        block.short = nn.Linear(17, 32)
        model.final_linear_video = nn.Linear(32, 32)
        with self.assertWarnsRegex(RuntimeWarning, "emulated"):
            stage_linear_layers(model, {"quantizeMode":"fp8", "quantizeBackend":"auto"}, "cpu")
        self.assertIsInstance(block.q, FrozenLinear)
        for layer in (block.time_embedding, block.short, model.final_linear_video):
            self.assertNotIsInstance(layer, FrozenLinear)
        self.assertEqual(model.stelaxis_quantization, ("emulated",))
        x = torch.ones(3,32,requires_grad=True)
        block.q(x).sum().backward()
        self.assertTrue(torch.isfinite(x.grad).all())

    def test_paged_adam_matches_full_step_and_preserves_group_identity(self):
        from copy import deepcopy
        from stelaxis_train.memory import step_offloaded
        model = nn.Sequential(nn.Linear(8,8),nn.Linear(8,4))
        other = deepcopy(model)
        original, paged = (torch.optim.AdamW(m.parameters(), lr=1e-3) for m in (model,other))
        groups = paged.param_groups
        for _ in range(3):
            for m in (model,other):
                m.zero_grad()
                m(torch.ones(2,8)).sum().backward()
            original.step()
            step_offloaded(paged, limit=4)
            self.assertIs(paged.param_groups, groups)
            for a,b in zip(model.parameters(),other.parameters()):
                torch.testing.assert_close(a,b)
                torch.testing.assert_close(original.state[a]["exp_avg"],paged.state[b]["exp_avg"])

    def test_persistent_compile_cache_and_isolation(self):
        import os
        from unittest.mock import patch
        from stelaxis_train.cli import isolation
        with tempfile.TemporaryDirectory() as tmp, patch.object(Path,"home",return_value=Path(tmp).resolve()):
            with isolation({"torchCompile":True}):
                target = Path(os.environ["TORCHINDUCTOR_CACHE_DIR"])
                self.assertTrue(target.is_dir())
            with isolation({"torchCompile":True}):
                self.assertEqual(target, Path(os.environ["TORCHINDUCTOR_CACHE_DIR"]))
            with isolation({"torchCompile":True,"persistCompileCache":False}) as root:
                self.assertEqual(root, Path(os.environ["TORCHINDUCTOR_CACHE_DIR"]))
