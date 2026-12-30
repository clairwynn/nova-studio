"""Noise contracts, diagnostics, and protected optimizer boundaries."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from training_fixture import Batches, TARGETS, config, tiny, torch
from stelaxis_train import health
from stelaxis_train.health import Health
from stelaxis_train.losses import add_noise, prediction_loss, sample_times, TimeProfile
from stelaxis_train.networks import inject
from stelaxis_train.optimizers import build_optimizer
from stelaxis_train.schedulers import Schedule
from stelaxis_train.training_options import prepare


class Sampling(unittest.TestCase):
    def test_every_distribution_is_finite_and_repeatable(self):
        x = torch.empty(128, 8, 2)
        distributions = ("uniform", "linear", "weighted", "sigmoid", "shift", "sigma", "flux_shift",
                         "truncated_logit_normal", "lognorm_blend")
        outputs = []
        for name in distributions:
            with self.subTest(name=name):
                cfg = {"timestepSampling": name}
                first = sample_times(x, cfg, torch.Generator().manual_seed(11))
                second = sample_times(x, cfg, torch.Generator().manual_seed(11))
                self.assertTrue(torch.equal(first, second))
                self.assertEqual(first.shape, (128,))
                self.assertTrue(bool(((first >= 0) & (first <= 1)).all()))
                self.assertFalse(any(torch.equal(first, values) for values in outputs))
                outputs.append(first)
                if name == "linear":
                    self.assertTrue(torch.equal((first * 128).long().sort().values, torch.arange(128)))

    def test_shape_aware_shift_and_custom_weight_density(self):
        small = torch.empty(16, 4, 32, 32)
        large = torch.empty(16, 4, 112, 112)
        cfg = {"timestepSampling": "flux_shift"}
        a = sample_times(small, cfg, torch.Generator().manual_seed(33))
        b = sample_times(large, cfg, torch.Generator().manual_seed(33))
        self.assertTrue(bool((a < b).all()))
        profile = TimeProfile(density=(0, 0, 0, 1))
        weighted = sample_times(small, {"timestepSampling": "weighted"}, torch.Generator().manual_seed(33), profile)
        self.assertTrue(bool((weighted >= 0.75).all()))

    def test_diagonal_and_zero_snr_limits(self):
        x = torch.zeros(4, 2, 3, 3)
        t = torch.tensor([0.0, 0.5, 0.75, 1.0])
        for scheme in ("none", "cosmap", "sigma_sqrt", "mode", "logit_normal"):
            cfg = {"weightingScheme": scheme}
            batch = add_noise(x, cfg, timesteps=t)
            self.assertTrue(bool(torch.isfinite(prediction_loss(x, batch, cfg))))
        cfg = {"noiseScheduler": "ddpm", "vParameterization": True, "zeroTerminalSnr": True,
               "minSnrGamma": 5, "debiasedEstimation": True}
        batch = add_noise(x, cfg, timesteps=t)
        self.assertEqual(batch.snr[-1], 0)
        self.assertTrue(bool(torch.isfinite(prediction_loss(x, batch, cfg))))
        with self.assertRaisesRegex(ValueError, "cannot silently combine"):
            prediction_loss(x, batch, cfg | {"scaleVPredLoss": True})

    def test_rex_curvature_and_piecewise_step(self):
        cfg = config(20)
        cfg["scheduler"] = {"type": "rex", "args": {"d": 0.5}}
        cfg = prepare(cfg, Batches())
        net = inject(tiny(), TARGETS, cfg["network"])
        opt = build_optimizer(net, cfg["optimizer"])
        schedule = Schedule(opt, cfg)
        schedule.cursor = 10
        self.assertAlmostEqual(schedule.multiplier(), 2/3)
        schedule.cursor = 20
        self.assertEqual(schedule.multiplier(), 0.0)
        cfg["scheduler"].update(type="piecewise", args={"mode": "step"}, piecewisePoints=[
            {"step": 5, "lrMultiplier": 0.3}, {"step": 15, "lrMultiplier": 0.1}])
        schedule = Schedule(opt, cfg)
        for index, value in ((0, 1.0), (5, 0.3), (12, 0.3), (15, 0.1), (20, 0.1)):
            schedule.cursor = index
            self.assertAlmostEqual(schedule.multiplier(), value)

    def test_disabled_blocks_and_signed_weights(self):
        cfg = config()
        cfg["network"].update(blockDims={"value": 0}, blockLrMultipliers={"project": 0},
                              blockWeights={"query": -0.5})
        net = inject(tiny(), TARGETS, prepare(cfg, Batches())["network"])
        self.assertEqual(set(net.adapters), {"query", "final"})
        self.assertLess(net.adapters["query"].scale, 0)

    def test_bounded_diagnostics_and_real_validation_signals(self):
        net = inject(tiny(), TARGETS, prepare(config(), Batches())["network"])
        report = Health()
        for m in net.members.values():
            m.tensor.grad = torch.ones_like(m.tensor)
        with patch.object(health, "SNAPSHOT_ELEMENTS", 16), torch.no_grad():
            before = report.snapshot(net)
            self.assertLessEqual(sum(t.numel() for t in before.values()), 16 + len(before))
            for item in net.members.values():
                item.tensor.add_(0.1)
            result = report.measure(1, net, before, 12.0)
            self.assertTrue(result["sampled"])
            self.assertEqual(result["status"], "grad_explode")
            self.assertGreater(result["maxUpdateRatio"], 0)
            self.assertLessEqual(len(result["topLayers"]), 12)
        for step in range(2, 52):
            state = report.measure(step, net, report.snapshot(net), 0.0)
        self.assertEqual(state["status"], "zero_grad")
        self.assertFalse(report.add_validation(4, 0.1))
        self.assertFalse(report.add_validation(3, 0.2))
        self.assertFalse(report.add_validation(2, 0.3))
        self.assertTrue(report.add_validation(1, 0.4))
        self.assertFalse(report.add_validation(0.5, 0.2))

    def test_flowmatch_heun_sampler_and_automagic2_offload(self):
        from types import SimpleNamespace
        from stelaxis_train.model_packs.base import BaseModelPack, Components, TrainModules
        from stelaxis_train.model_packs.conditioning import TextCond

        class ToyPack(BaseModelPack):
            pack_id = "toy"
            channels = 16
            downsample = 8

            def encode_text(self, captions, components):
                return TextCond(torch.zeros(len(captions), 1, 1))

            def predict(self, latents, times, cond, modules):
                return torch.full_like(latents, float(2.0 * times.item()))

            def eligible(self, name):
                return False

        class FakeVae(torch.nn.Module):
            def __init__(self):
                super().__init__()
                self.weight = torch.nn.Parameter(torch.zeros(1))
                self.config = SimpleNamespace(latents_mean=[0.0] * 16, latents_std=[1.0] * 16)
                self.seen = []

            def decode(self, raw, return_dict=False):
                self.seen.append(raw.detach().clone())
                return (torch.zeros(1, 3, 1, 64, 64),)

        vae = FakeVae()
        pack = ToyPack()
        modules = Components(TrainModules(torch.nn.Linear(1, 1), torch.nn.Linear(1, 1)), None, vae, {},
                             compute_device=torch.device("cpu"), compute_dtype=torch.float32)
        base_opts = {"steps": 4, "guidanceScale": 1.0, "width": 64, "height": 64, "seed": 7}
        pack.generate_sample("p", modules, {**base_opts, "sampler": "euler"})
        pack.generate_sample("p", modules, {**base_opts, "sampler": "flowmatch_euler"})
        pack.generate_sample("p", modules, {**base_opts, "sampler": "flowmatch"})
        self.assertTrue(torch.equal(vae.seen[0], vae.seen[1]))
        self.assertFalse(torch.allclose(vae.seen[0], vae.seen[2]))
        # Exact integral of 2t from t=1..0 is -1.0; Heun (t>0) is strictly closer than 1st-order Euler.
        gen = torch.Generator(device="cpu").manual_seed(7)
        z0 = torch.randn(1, 16, 8, 8, generator=gen, dtype=torch.float32).unsqueeze(2)
        exact = z0 - 1.0
        self.assertLess((vae.seen[2] - exact).abs().mean().item(), (vae.seen[0] - exact).abs().mean().item())
        with self.assertRaisesRegex(ValueError, "Euler|FlowMatch"):
            pack.generate_sample("p", modules, {**base_opts, "sampler": "unknown"})
        offload_cfg = config(2)
        offload_cfg["optimizer"]["type"] = "automagic2"
        offload_cfg["runtime"]["cpuOffload"] = True
        self.assertEqual(prepare(offload_cfg, Batches())["optimizer"]["type"], "automagic2")


if __name__ == "__main__":
    unittest.main()
