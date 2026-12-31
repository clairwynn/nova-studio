"""Prove smoke performs real work and cannot publish, acknowledge or pollute a run."""
import hashlib
import io
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from training_fixture import Batches, FINGERPRINT, TARGETS, compute_loss, config, execute, tiny, torch
from stelaxis_train.trainer import smoke_one_step


def inventory(root: Path):
    return {p.relative_to(root).as_posix(): (p.stat().st_mtime_ns, hashlib.sha256(p.read_bytes()).hexdigest())
            for p in root.rglob("*") if p.is_file()}


class NoUpdate(torch.optim.Optimizer):
    def __init__(self, params, lr, weight_decay):
        super().__init__(params, dict(lr=lr, weight_decay=weight_decay))

    def step(self, closure=None):
        return None


class Smoke(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)

    def check(self, cfg, target, *, loss=compute_loss, **kwargs):
        model, source, output = tiny().eval(), Batches(), io.StringIO()
        files = inventory(self.root)
        saved = {k: v.detach().clone() for k, v in model.state_dict().items()}
        flags = {k: v.requires_grad for k, v in model.named_parameters()}
        original_rng = torch.get_rng_state()
        previous = source.state_dict()
        try:
            return smoke_one_step(cfg, model=model, batches=source, target_modules=TARGETS, compute_loss=loss,
                                  run_dir=target, fingerprint=FINGERPRINT, stream=output,
                                  sample=lambda *_: self.fail("preview called during smoke"), **kwargs)
        finally:
            self.assertFalse(model.training)
            self.assertEqual(inventory(self.root), files)
            self.assertEqual(output.getvalue(), "")
            self.assertEqual(source.cursor, previous["cursor"])
            self.assertTrue(torch.equal(previous["generator"], source.state_dict()["generator"]))
            self.assertTrue(torch.equal(original_rng, torch.get_rng_state()))
            self.assertEqual(flags, {k: v.requires_grad for k, v in model.named_parameters()})
            self.assertEqual(model.state_dict().keys(), saved.keys())
            self.assertTrue(all(torch.equal(v, model.state_dict()[k]) for k, v in saved.items()))

    def test_no_directory_and_no_sample_or_hook(self):
        for kind in ("lora", "full"):
            cfg = config()
            cfg["network"]["type"] = kind
            cfg["sampling"].update(enabled=True, every=1, prompts=["test"])
            cfg["saving"].update(saveEverySteps=1, postExportCommand="never")
            cfg["hooks"] = [{"stage": "on_step", "script": "never"}]
            cfg["caching"] = {"cacheLatentsToDisk": True, "cacheTextEmbeddings": True, "cacheTextEmbeddingsToDisk": True}
            target = self.root / "no-side-effects"
            result = self.check(cfg, target)
            self.assertEqual([result[k] for k in ("forwardSteps", "backwardSteps", "optimizerSteps")], [2, 2, 1])
            self.assertEqual((result["startStep"], result["endStep"]), (0, 1))
            self.assertGreater(result["gradNorm"], 0)
            self.assertGreater(result["maxUpdateRatio"], 0)
            self.assertFalse(target.exists())

    def test_ten_plus_one_matches_resume_without_consuming_commands(self):
        cfg = config()
        root = self.root / "real-control"
        pause, *_ = execute(root, cfg, {10: {"pause": {"requestId": "pause"}}})
        restored = cfg | {"resumeStatePath": str(pause.state_path)}
        (root / "control" / "graceful_stop.json").write_text('{"requestId":"stop"}', encoding="utf-8")
        result = self.check(restored, root)
        self.assertEqual((result["startStep"], result["endStep"]), (10, 11))
        self.assertEqual(result["optimizerSteps"], 1)
        _, _, _, events = execute(self.root / "different", restored)
        self.assertEqual(result["loss"], events.losses[0])

    def test_epoch_tail_reports_only_the_remaining_microbatches(self):
        cfg = config() | {"horizonMode": "epochs", "epochs": 1, "gradAccum": 12, "scheduler": {"type": "constant"}}
        first = self.check(cfg, self.root / "short")
        self.assertEqual([first[k] for k in ("startMicro", "endMicro", "batchesPerEpoch")], [0, 8, 8])
        self.assertEqual([first[k] for k in ("forwardSteps", "backwardSteps", "optimizerSteps")], [8, 8, 1])
        cfg["gradAccum"] = 6
        paused, *_ = execute(self.root / "partial", cfg, {1: {"pause": {"requestId": "p"}}})
        resumed = cfg | {"resumeStatePath": str(paused.state_path)}
        tail = self.check(resumed, self.root / "tail")
        self.assertEqual([tail[k] for k in ("startMicro", "endMicro", "batchesPerEpoch")], [6, 8, 8])
        self.assertEqual([tail[k] for k in ("forwardSteps", "backwardSteps", "optimizerSteps")], [2, 2, 1])
        result, _, batches, events = execute(self.root / "finish", resumed)
        self.assertEqual((result.step, batches.cursor, events.losses), (2, 8, [tail["loss"]]))

    def test_cannot_count_planned_steps_or_parameter_only_objective(self):
        def fake(model, *_):
            return next(p for p in model.parameters() if p.requires_grad).square().sum()
        with self.assertRaisesRegex(RuntimeError, "verified forward"):
            self.check(config(), self.root / "fake", loss=fake)
        with self.assertRaisesRegex(RuntimeError, "did not change"):
            cfg = config()
            cfg["optimizer"]["type"] = "test.NoUpdate"
            self.check(cfg, self.root / "no-update", optimizer_classes={"test.NoUpdate": NoUpdate})


if __name__ == "__main__":
    unittest.main()
