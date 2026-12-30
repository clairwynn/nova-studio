"""Structured adaptation must move real weights and be exactly mergeable."""
import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from training_fixture import Batches, config, torch, nn

from stelaxis_train.networks import inject
from stelaxis_train.optimizers import build_optimizer
from stelaxis_train.training_options import prepare


class StructuredAdapters(unittest.TestCase):
    def test_real_gradients_frozen_base_exact_reloads_and_merge(self):
        for kind in ("lokr", "loha", "dora", "oft", "boft", "lora", "locon"):
            with self.subTest(kind=kind), torch.random.fork_rng(devices=[]):
                torch.random.default_generator.manual_seed(219)
                cfg = config()
                cfg["network"] = {"type": kind, "linearDim": 4, "linearAlpha": 3}
                cfg = prepare(cfg, Batches())
                model = nn.Sequential(nn.Linear(16, 24))
                original = copy.deepcopy(model)
                x = torch.randn(2, 5, 16)
                target = torch.randn(2, 5, 24)
                baseline = model(x).detach()
                block = inject(model, ["0"], cfg["network"])
                self.assertTrue(torch.allclose(model(x), baseline, atol=1e-5, rtol=1e-5))
                opt = build_optimizer(block, cfg["optimizer"])
                for _ in range(4):
                    opt.zero_grad(set_to_none=True)
                    loss = (model(x) - target).square().mean()
                    loss.backward()
                    gradients = [m.tensor.grad for m in block.members.values()]
                    self.assertTrue(all(g is not None and bool(g.isfinite().all()) for g in gradients))
                    self.assertGreater(sum(float(g.abs().sum()) for g in gradients), 0)
                    opt.step()
                self.assertTrue(torch.equal(model[0].base.weight, original[0].weight))
                expected = model.eval()(x).detach()
                self.assertFalse(torch.allclose(expected, baseline))
                reloaded = copy.deepcopy(original)
                restored = inject(reloaded, ["0"], cfg["network"])
                restored.restore(block.state())
                self.assertLess(float((reloaded.eval()(x).detach() - expected).abs().max()), 1e-5)
                merged = block.merge_to(model)
                self.assertLess(float((merged(x).detach() - expected).abs().max()), 1e-5)
                if kind in ("oft", "boft"):
                    before, after = original[0].weight, merged[0].weight
                    self.assertTrue(torch.allclose(before.T @ before, after.T @ after, atol=1e-5))

    def test_non_square_kronecker_and_hadamard_factored_path(self):
        for kind in ("lokr", "loha"):
            cfg = config()
            cfg["network"] = {"type": kind, "linearDim": 3, "linearAlpha": 3}
            model = nn.Sequential(nn.Linear(24, 48))
            net = inject(model, ["0"], prepare(cfg, Batches())["network"])
            with torch.no_grad():
                for parameter in net.state().values():
                    parameter.normal_(0.0, 0.25)
                x = torch.randn(5, 24)
                expected = model.eval()(x)
                self.assertTrue(torch.allclose(net.merge_to(model)(x), expected, atol=1e-5))

    def test_full_parameter_selection_and_freeze_schedule(self):
        model = nn.Sequential(nn.Linear(8, 8), nn.Linear(8, 4))
        cfg = config()
        cfg["network"] = {"type": "full", "excludePatterns": ["bias$"],
                          "freezeSchedule": [{"pattern": r"^0\.", "unfreezeAtStep": 2}]}
        net = inject(model, [], prepare(cfg, Batches())["network"])
        self.assertEqual(net.members.keys(), {"0.weight", "1.weight"})
        self.assertFalse(model[0].weight.requires_grad)
        self.assertTrue(model[1].weight.requires_grad)
        net.assign_step(2)
        self.assertTrue(model[0].weight.requires_grad)
        self.assertFalse(model[0].bias.requires_grad)

    def test_bf16_lora_precision_across_all_adapter_families(self):
        for kind in ("lokr", "loha", "dora", "oft", "boft", "lora", "locon"):
            with self.subTest(kind=kind), torch.random.fork_rng(devices=[]):
                torch.random.default_generator.manual_seed(317)
                cfg = config()
                cfg["network"] = {"type": kind, "linearDim": 4, "linearAlpha": 4}
                cfg = prepare(cfg, Batches())
                model = nn.Sequential(nn.Linear(16, 24))
                block = inject(model, ["0"], cfg["network"])
                for member in block.members.values():
                    member.tensor.data = member.tensor.data.to(dtype=torch.bfloat16)
                x = torch.randn(2, 5, 16)
                target = torch.randn(2, 5, 24)
                opt = build_optimizer(block, cfg["optimizer"])
                for _ in range(2):
                    opt.zero_grad(set_to_none=True)
                    loss = (model(x) - target).square().mean()
                    loss.backward()
                    self.assertTrue(all(m.tensor.grad is not None and bool(m.tensor.grad.isfinite().all())
                                        for m in block.members.values()))
                    opt.step()
                expected = model.eval()(x).detach()
                merged = block.merge_to(model)
                self.assertLess(float((merged(x).detach() - expected).abs().max()), 1e-4)

    def test_lora_plus_applies_to_structured_up_factors(self):
        for kind, boosted in (("lokr", {"0.lokr_w2_a"}), ("loha", {"0.hada_w1_a", "0.hada_w2_a"}), ("oft", set())):
            with self.subTest(kind=kind):
                cfg = config()
                cfg["network"] = {"type": kind, "linearDim": 4, "linearAlpha": 4}
                cfg["optimizer"].update(lr=0.01, loraPlusLrRatio=4.0)
                cfg = prepare(cfg, Batches())
                block = inject(nn.Sequential(nn.Linear(16, 24)), ["0"], cfg["network"])
                opt = build_optimizer(block, cfg["optimizer"])
                by_param = {id(p): g["lr"] for g in opt.param_groups for p in g["params"]}
                for name, member in block.members.items():
                    self.assertAlmostEqual(by_param[id(member.tensor)], 0.04 if name in boosted else 0.01)

    def test_network_patterns_reject_redos_and_allow_layer_regexes(self):
        bad_patterns = ("(a+)+$", "([a-z]*)*", "(a|aa)+", "((a|aa))+", "(a{1,5}){2,5}",
                        "a++", "(?<=x)a", r"(a)\1", "a" * 257)
        for bad in bad_patterns:
            for field in ("includePatterns", "excludePatterns", "freezeSchedule"):
                with self.subTest(bad=bad, field=field):
                    cfg = config()
                    cfg["network"][field] = ([{"pattern": bad, "unfreezeAtStep": 1}]
                                             if field == "freezeSchedule" else [bad])
                    with self.assertRaises(ValueError):
                        inject(nn.Sequential(nn.Linear(8, 8)), ["0"], prepare(cfg, Batches())["network"])
        safe = r"transformer_blocks\.\d+\.(attn[12]\.(to_q|to_k|to_v|to_out\.0)|ff\.net\.(0\.proj|2))"
        cfg = config()
        cfg["network"]["excludePatterns"] = [safe]
        net = inject(nn.Sequential(nn.Linear(8, 8)), ["0"], prepare(cfg, Batches())["network"])
        self.assertEqual(set(net.adapters), {"0"})
