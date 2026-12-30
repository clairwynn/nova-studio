"""Independent stateful optimizer and host-integration checks."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from training_fixture import Batches, Events, TARGETS, compute_loss, config, execute, tiny, torch, train

from safetensors.torch import load_file
from stelaxis_train.checkpoints.codec import decode
from stelaxis_train.networks import inject
from stelaxis_train.optimizers import build_optimizer
from stelaxis_train.training_options import prepare


class Optimizers(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)

    def test_resume_for_each_cpu_optimizer(self):
        for kind in ("lion", "automagic", "automagic2", "automagic3", "came", "adamw_schedulefree", "adafactor",
                     "adamw", "adam", "sgd", "radam", "rmsprop", "cautious_adamw", "sophia", "ademamix", "compass"):
            with self.subTest(kind=kind):
                cfg = config(6)
                cfg["optimizer"].update(type=kind, lr=0.003)
                cfg["scheduler"] = {"type": "constant"}
                ref, _, _, a = execute(self.root / kind / "initial", cfg)
                mid, _, _, b = execute(self.root / kind / "mid", cfg, {3: {"pause": {"requestId": kind}}})
                end, _, _, c = execute(self.root / kind / "end", cfg | {"resumeStatePath": str(mid.state_path)})
                self.assertEqual(a.losses, b.losses + c.losses)
                first, last = load_file(str(ref.weights_path)), load_file(str(end.weights_path))
                self.assertTrue(all(torch.equal(x, last[name]) for name, x in first.items()))
                if kind == "adamw_schedulefree":
                    training = decode(ref.state_path)["network"]
                    self.assertTrue(any(not torch.equal(first[name], x) for name, x in training.items()))

    def test_external_equivalence(self):
        from importlib.util import find_spec
        for kind, module in [("prodigy8bit", "prodigyopt"), ("prodigy", "prodigyopt"), ("dadapt_adam", "dadaptation"),
                             ("dadapt_lion", "dadaptation"), ("dadapt_adagrad", "dadaptation"),
                             ("prodigy_schedulefree", "prodigyplus")]:
            with self.subTest(kind=kind):
                if find_spec(module) is None:
                    self.skipTest(f"optional training dependency: {module}")
                cfg = config(6)
                cfg["optimizer"].update(type=kind, lr=1.0)
                cfg["scheduler"] = {"type": "constant"}
                ref, _, _, a = execute(self.root / kind / "all", cfg)
                mid, _, _, b = execute(self.root / kind / "mid", cfg, {3: {"pause": {"requestId": kind}}})
                end, _, _, c = execute(self.root / kind / "end", cfg | {"resumeStatePath": str(mid.state_path)})
                self.assertEqual(a.losses, b.losses + c.losses)
                first, last = load_file(str(ref.weights_path)), load_file(str(end.weights_path))
                self.assertTrue(all(torch.equal(x, last[name]) for name, x in first.items()))
                self.assertTrue(any(v.abs().max().item() > 0 for k, v in last.items() if "lora_B" in k))

                if kind == "prodigy8bit":
                    slots = decode(end.state_path)["optimizer"]["state"]
                    for row in slots.values():
                        self.assertEqual(row["exp_avg_sq"]["code"].dtype, torch.uint8)
                        self.assertEqual(row["exp_avg_sq"]["scale"].dtype, torch.float32)

    def test_automagic_adapts_by_coordinate(self):
        from stelaxis_train.optimizers.automagic import Automagic
        x = torch.nn.Parameter(torch.ones(3))
        opt = Automagic([x], lr=1.e-4)
        for grad in ([1., -1., 0.], [1., 1., 0.]):
            x.grad = torch.tensor(grad)
            opt.step()
        torch.testing.assert_close(opt.state[x]["rates"], torch.tensor([1.01e-4, .99e-4, 1.e-4]))
        self.assertEqual(float(x[2].detach()), 1.)

    def test_save_does_not_perturb_schedule_free_updates(self):
        cfg = config(8)
        cfg["optimizer"]["type"] = "adamw_schedulefree"
        _, _, _, reference = execute(self.root / "continuous", cfg)
        _, _, _, saves = execute(self.root / "snapshots", cfg,
                                 {i: {"save_now": {"requestId": f"save_{i}"}} for i in (1, 3, 4, 5)})
        self.assertEqual(reference.losses, saves.losses)

    def test_explicit_optimizer_approval(self):
        from unittest.mock import patch
        from stelaxis_train.cli import approved_optimizer
        name = "torch.optim.RMSprop"
        with patch("importlib.import_module") as lookup:
            for grant in (None, "another.Class"):
                with self.assertRaisesRegex(ValueError, "approval"):
                    approved_optimizer(name, grant)
            lookup.assert_not_called()
        self.assertIs(approved_optimizer(name, name)[name], torch.optim.RMSprop)
        for cls_name in ("Automagic", "Automagic2", "Automagic3", "Lion", "CAME", "ScheduleFreeAdamW",
                         "AdEMAMix", "CautiousAdamW", "Compass", "Sophia", "Adafactor"):
            full = "stelaxis_train.optimizers." + cls_name
            resolved = approved_optimizer(full, full)[full]
            self.assertTrue(issubclass(resolved, torch.optim.Optimizer))
        from importlib.util import find_spec
        if find_spec("prodigyopt") is not None:
            full = "stelaxis_train.optimizers.Prodigy8bit"
            self.assertTrue(issubclass(approved_optimizer(full, full)[full], torch.optim.Optimizer))
        with self.assertRaisesRegex(ValueError, "optimizer class"):
            approved_optimizer("torch.nn.Linear", "torch.nn.Linear")

    def test_builtin_adafactor_fallback_matches_pause_resume(self):
        from unittest.mock import patch
        from stelaxis_train.optimizers.adafactor import Adafactor as FallbackAdafactor
        with patch("stelaxis_train.optimizers.resolve_adafactor", return_value=FallbackAdafactor):
            cfg = config(6)
            cfg["optimizer"].update(type="adafactor", lr=0.003)
            cfg["scheduler"] = {"type": "constant"}
            ref, _, _, a = execute(self.root / "adafactor_fb" / "all", cfg)
            mid, _, _, b = execute(self.root / "adafactor_fb" / "mid", cfg, {3: {"pause": {"requestId": "af-fb"}}})
            end, _, _, c = execute(self.root / "adafactor_fb" / "end", cfg | {"resumeStatePath": str(mid.state_path)})
            self.assertEqual(a.losses, b.losses + c.losses)
            first, last = load_file(str(ref.weights_path)), load_file(str(end.weights_path))
            self.assertTrue(all(torch.equal(x, last[name]) for name, x in first.items()))

    def test_cpu_rejects_8bit_and_unregistered_constructors(self):
        cfg = prepare(config(), Batches())
        net = inject(tiny(), TARGETS, cfg["network"])
        for kind in ("adamw8bit", "torch.nn.Linear", "os.system", "unregistered.Optimizer", "unknown"):
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                build_optimizer(net, cfg["optimizer"] | {"type": kind})
        known = build_optimizer(net, cfg["optimizer"] | {"type": "torch.optim.AdamW"})
        self.assertIsInstance(known, torch.optim.AdamW)
        extra = build_optimizer(net, cfg["optimizer"] | {"type": "trusted.Example"},
                                {"trusted.Example": torch.optim.AdamW})
        self.assertIsInstance(extra, torch.optim.AdamW)
        with self.assertRaises(ValueError):
            build_optimizer(net, cfg["optimizer"] | {"args": {"betas": [0.9, float("inf")]}})

    def test_low_precision_export_retains_full_training_precision(self):
        cfg = config(4)
        cfg["runtime"]["savePrecision"] = "bf16"
        result, *_ = execute(self.root, cfg)
        state = decode(result.state_path)
        exported = load_file(str(result.weights_path))
        for name, value in state["network"].items():
            self.assertEqual(value.dtype, torch.float32)
            self.assertEqual(exported[name].dtype, torch.bfloat16)
            self.assertTrue(torch.equal(value.bfloat16(), exported[name]))

    def test_callback_stops_at_a_complete_optimizer_boundary(self):
        batches, events = Batches(), Events(self.root)
        result = train(config(8), model=tiny(), target_modules=TARGETS, run_dir=self.root, fingerprint="cpu",
                       batches=batches, compute_loss=compute_loss, stream=events,
                       stop_requested=lambda: batches.cursor >= 5)
        self.assertEqual((result.step, batches.cursor, result.exit_code, result.status), (3, 6, 0, "stopped"))
        self.assertTrue(result.state_path.is_dir())

    def test_first_step_after_resume_still_requires_gradient(self):
        cfg = config(6)
        mid, *_ = execute(self.root / "first", cfg, {4: {"pause": {"requestId": "pause"}}})
        with self.assertRaisesRegex(RuntimeError, "gradients are all zero"):
            execute(self.root / "second", cfg | {"resumeStatePath": str(mid.state_path)},
                    loss=lambda *args: 0.0 * compute_loss(*args))


if __name__ == "__main__":
    unittest.main()
