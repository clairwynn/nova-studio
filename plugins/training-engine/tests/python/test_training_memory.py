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
