"""Small-scale numerical checks of network, schedules and target construction."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from training_fixture import Batches, TARGETS, config, execute, torch, tiny, nn

from safetensors.torch import load_file
from stelaxis_train.losses import add_noise, prediction_loss
from stelaxis_train.networks import inject
from stelaxis_train.optimizers import build_optimizer
from stelaxis_train.schedulers import KINDS, Schedule
from stelaxis_train.training_options import prepare


class Math(unittest.TestCase):
    def test_training_fixed_pair_progresses(self):
        cfg = config(15)
        cfg.update(network={"linearDim": 8, "linearAlpha": 8}, optimizer={"type": "adamw", "lr": 0.035,
                   "weightDecay": 0.0, "maxGradNorm": 0.5}, scheduler={"type": "constant"})
        with tempfile.TemporaryDirectory() as folder:
            projections = ["input", "query", "key", "value", "project", "final"]
            final, model, _, stream = execute(Path(folder), cfg, batches=Batches(stochastic=False), targets=projections)
            self.assertEqual(final.step, 15)
            self.assertEqual(model.forwards, 30)
            self.assertLess(stream.losses[-1], stream.losses[0] * 0.3)
            self.assertGreater(sum(b < a for a, b in zip(stream.losses, stream.losses[1:])), 10)
            self.assertGreater(max(r["gradNorm"] for r in stream.records if "gradNorm" in r), 0.5)
            gradients = [p.grad for p in model.parameters() if p.grad is not None]
            self.assertLessEqual(torch.stack([p.norm() for p in gradients]).norm().item(), 0.50001)

    def test_reloaded_and_merged_adapters_match(self):
        with tempfile.TemporaryDirectory() as folder:
            cfg = config(3)
            saved, trained, _, _ = execute(Path(folder), cfg)
            fresh = tiny()
            aux = inject(fresh, TARGETS, prepare(cfg, Batches())["network"])
            aux.restore(load_file(str(saved.weights_path)))
            x, _, t = next(Batches(stochastic=False))
            with torch.no_grad():
                expected = trained.eval()(x, t)
                reloaded = fresh.eval()(x, t)
                merged = aux.merge_to(fresh)(x, t)
            self.assertLess((expected - reloaded).abs().max().item(), 1e-5)
            self.assertLess((expected - merged).abs().max().item(), 1e-5)

    def test_convolution_injection_and_exclusion(self):
        model = nn.Sequential(nn.Conv2d(3, 5, 3, padding=1), nn.Conv2d(5, 2, 1))
        frozen = model[1].weight.clone()
        cfg = config()
        cfg["network"].update(type="locon", convDim=2, convAlpha=3, excludePatterns=["^1$"])
        n = inject(model, ["0", "1"], prepare(cfg, Batches())["network"])
        self.assertEqual(set(n.adapters), {"0"})
        model.eval()
        x = torch.randn(1, 3, 8, 8)
        with torch.no_grad():
            n.adapters["0"].lora_B.weight.normal_()
            expected = model(x)
            merged = n.merge_to(model)(x)
        self.assertTrue(torch.equal(model[1].weight, frozen))
        self.assertLess((expected - merged).abs().max().item(), 1e-5)

    def test_group_rates_patch_and_lora_plus(self):
        model = nn.ModuleDict({k: nn.Linear(4, 4) for k in ("project", "te1", "te2")})
        cfg = config()
        cfg["network"].update(trainTextEncoder=True, trainTextEncoder2=True)
        cfg["optimizer"].update(type="sgd", unetLr=0.2, textEncoderLr=0.05,
                                textEncoder2Lr=0.01, loraPlusLrRatio=4, weightDecay=0)
        cfg["scheduler"] = {"type": "constant"}
        cfg = prepare(cfg, Batches())
        n = inject(model, list(model), cfg["network"])
        opt = build_optimizer(n, cfg["optimizer"])
        s = Schedule(opt, cfg)
        expected = {"main": 0.2, "te1": 0.05, "te2": 0.01}
        self.assertEqual(len(opt.param_groups), 6)
        ids = [id(p) for g in opt.param_groups for p in g["params"]]
        self.assertEqual(len(ids), len(set(ids)))
        with torch.no_grad():
            for group in opt.param_groups:
                for p in group["params"]:
                    p.zero_()
                    p.grad = torch.ones_like(p)
        opt.step()
        for group in opt.param_groups:
            lr = expected[group["component"]] * (4 if group["role"] == "B" else 1)
            self.assertAlmostEqual(group["lr"], lr)
            self.assertAlmostEqual(-group["params"][0][0, 0].item(), lr)
        s.rebaseline_lrs(cfg["optimizer"] | {"unetLr": 0.003})
        s.step()
        self.assertEqual(s.base_lrs[:2], [0.003, 0.012])
        self.assertEqual([g["initial_lr"] for g in opt.param_groups], s.base_lrs)

        from stelaxis_train.control import apply_patch
        apply_patch(cfg, {"textEncoder2Lr":0.04, "loraPlusLrRatio":2, "weightDecay":0.01, "maxGradNorm":0}, s)
        self.assertEqual(cfg["optimizer"]["maxGradNorm"], 0)
        self.assertTrue(all(g["weight_decay"] == 0.01 for g in opt.param_groups))
        self.assertEqual([g["initial_lr"] for g in opt.param_groups if g["component"] == "te2"], [0.04, 0.08])
        apply_patch(cfg, {"loraPlusLrRatio":3}, s)
        self.assertEqual([g["initial_lr"] for g in opt.param_groups if g["component"] == "te2"], [0.04, 0.12])

    def test_scheduler_shapes_and_resume(self):
        for name in KINDS:
            with self.subTest(name=name):
                cfg = config(20)
                cfg["scheduler"].update(type=name, piecewisePoints=[{"step": 10, "lrMultiplier": 0.3}])
                cfg = prepare(cfg, Batches())
                network = inject(tiny(), TARGETS, cfg["network"])
                optimizer = build_optimizer(network, cfg["optimizer"])
                schedule = Schedule(optimizer, cfg)
                for _ in range(11):
                    schedule.step()
                rates = schedule.lr_map()
                cursor = schedule.state_dict()
                other = Schedule(optimizer, cfg)
                other.load_state_dict(cursor, cfg)
                self.assertEqual(rates, other.lr_map())
                self.assertTrue(0 <= next(iter(rates.values())) <= 0.015)

    def test_noise_targets_and_mask(self):
        x = torch.tensor([[[[1.0, 2.0]]], [[[3.0, 4.0]]]])
        e = -x
        t = torch.tensor([0.0, 1.0])
        batch = add_noise(x, {}, noise=e, timesteps=t)
        self.assertTrue(torch.equal(batch.inputs[0], x[0]))
        self.assertTrue(torch.equal(batch.inputs[1], e[1]))
        self.assertTrue(torch.equal(batch.target, e - x))
        pred = batch.target + torch.tensor([[[[1.0, 3.0]]], [[[4.0, 2.0]]]])
        mask = torch.tensor([[[1, 0]], [[0, 1]]])
        loss = prediction_loss(pred, batch, {"lossType": "l2"}, weights=torch.tensor([2, 0.5]), mask=mask)
        self.assertAlmostEqual(loss.item(), 2.0)
        for kind in ("l2", "l1", "huber", "smooth_l1"):
            self.assertEqual(prediction_loss(batch.target, batch, {"lossType": kind}).item(), 0)
        ddpm = add_noise(x, {"noiseScheduler": "ddpm", "vParameterization": True}, noise=e, timesteps=t,
                         alphas_cumprod=torch.tensor([1.0, 0.0]))
        self.assertTrue(torch.equal(ddpm.target[0], e[0]))
        self.assertTrue(torch.equal(ddpm.target[1], -x[1]))


if __name__ == "__main__":
    unittest.main()
