"""CPU integration tests for optimizer updates, commands and transactional state."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from training_fixture import Batches, Events, TARGETS, compute_loss, config, execute, tiny, torch, train

from safetensors.torch import load_file
from stelaxis_train.checkpoints.codec import decode


class Resume(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_equivalent_twenty_steps_across_pause(self):
        cfg = config()
        actions = {
            3: {"patch_params": {"requestId": "tuning", "lr": 0.0075, "saveEverySteps": 8}},
            5: {"sample_now": {"requestId": "sample", "prompt": "test", "width": 64, "height": 64,
                               "steps": 3, "guidanceScale": 1.0}},
            6: {"save_now": {"requestId": "snapshot"}},
        }
        original, model, batches, events = execute(self.root / "original", cfg, actions)
        self.assertEqual((original.step, original.exit_code, original.status), (20, 0, "completed"))
        self.assertEqual(model.forwards, 41)
        self.assertEqual(batches.cursor, 40)
        self.assertGreater(events.records[0]["gradNorm"], 0)
        self.assertGreater(events.records[0]["layerHealth"]["maxUpdateRatio"], 0)
        self.assertTrue(all(torch.equal(p, q) for p, q in zip(model.key.parameters(), tiny().key.parameters())))
        self.assertTrue(any(v.abs().sum().item() > 0 for k, v in load_file(str(original.weights_path)).items()
                            if "lora_B" in k))
        tune = next(r for r in events.records if r.get("paramPatched"))
        self.assertEqual((tune["step"], tune["paramPatched"]["lr"]), (3, 0.0075))
        self.assertLess(next(r for r in events.records if r.get("step") == 4 and "lr" in r)["lr"], 0.0075)
        self.assertTrue(all(not p.requires_grad for n, p in model.named_parameters() if ".lora_" not in n))
        self.assertEqual(cfg["optimizer"]["lr"], 0.015)
        paused, _, first, before = execute(self.root / "pause", cfg, actions | {10: {"pause": {"requestId": "hold"}}})
        self.assertEqual((paused.step, paused.exit_code, paused.status), (10, 75, "paused"))
        self.assertTrue((paused.state_path / "state_manifest.json").is_file())
        self.assertTrue(before.records[-1]["paused"])
        self.assertEqual(first.cursor, 20)
        self.assertEqual(before.losses, events.losses[:10])
        restored = cfg | {"resumeStatePath": str(paused.state_path)}
        duplicate = {11: {"pause": {"requestId": "hold"}, "patch_params": {"requestId": "tuning", "lr": 0.8}}}
        result, _, second, after = execute(self.root / "different-directory", restored, duplicate)
        self.assertEqual((result.step, result.exit_code, result.status), (20, 0, "completed"))
        self.assertEqual(after.losses, events.losses[10:])
        self.assertEqual(first.draws + second.draws, batches.draws)
        self.assertEqual(second.cursor, 40)
        self.assertEqual(sum(r.get("controlAck", {}).get("status") == "duplicate" for r in after.records), 2)
        left, right = load_file(str(original.weights_path)), load_file(str(result.weights_path))
        self.assertEqual(left.keys(), right.keys())
        for k in left:
            self.assertTrue(torch.equal(left[k], right[k]), k)
        a, b = decode(original.state_path), decode(result.state_path)
        self.assertEqual(a["scheduler"], b["scheduler"])
        self.assertEqual(a["patch"], b["patch"])
        for k in a["ema"]:
            self.assertTrue(torch.equal(a["ema"][k], b["ema"][k]))

    def test_completed_stage_can_extend_only_its_horizon(self):
        for mode in ("steps", "epochs"):
            with self.subTest(mode=mode):
                root = self.root / mode
                first_cfg = config(4) | {"scheduler": {"type": "constant"}, "horizonMode": mode}
                if mode == "epochs":
                    first_cfg["epochs"] = 1
                end_cfg = first_cfg | ({"steps": 8} if mode == "steps" else {"epochs": 2})
                original, _, _, all_events = execute(root / "all", end_cfg)
                first, _, _, before = execute(root / "first", first_cfg)
                resume = end_cfg | {"resumeStatePath": str(first.state_path)}
                result, _, _, after = execute(root / "second", resume)
                self.assertEqual((first.step, result.step), (4, 8))
                self.assertEqual(before.losses + after.losses, all_events.losses)
                self.assertEqual(decode(result.state_path)["scheduler"]["cursor"], 8)
                for k, v in load_file(str(original.weights_path)).items():
                    self.assertTrue(torch.equal(v, load_file(str(result.weights_path))[k]), k)
                with self.assertRaisesRegex(ValueError, "does not match"):
                    execute(root / "changed-data", resume, fingerprint="other-source")
                changed = resume | {"optimizer": dict(resume["optimizer"], lr=0.2)}
                with self.assertRaisesRegex(ValueError, "does not match"):
                    execute(root / "changed-optimizer", changed)
                with self.assertRaisesRegex(ValueError, "already finished"):
                    execute(root / "finished", first_cfg | {"resumeStatePath": str(first.state_path)})
                paused, *_ = execute(root / "pause", first_cfg, {2: {"pause": {"requestId": "hold"}}})
                with self.assertRaisesRegex(ValueError, "does not match"):
                    execute(root / "bad-pause", end_cfg | {"resumeStatePath": str(paused.state_path)})

    def test_graceful_stop_and_no_double_save(self):
        result, _, batches, events = execute(self.root, config(), {
            4: {"graceful_stop": {"requestId": "exit"}, "save_now": {"requestId": "save"}}
        })
        self.assertEqual((result.step, result.exit_code, result.status), (4, 0, "stopped"))
        self.assertEqual(batches.cursor, 8)
        self.assertEqual(len(list((self.root / "output/state").glob("state_step_*"))), 1)
        self.assertEqual(sum("controlAck" in r for r in events.records), 2)
        self.assertTrue(result.state_path.is_dir())

    def test_extended_epoch_does_not_discard_batches_after_a_short_update(self):
        for accumulation in (6, 20):
            with self.subTest(accumulation=accumulation):
                base = self.root / str(accumulation)
                cfg = config() | {"horizonMode": "epochs", "epochs": 1, "gradAccum": accumulation,
                                  "scheduler": {"type": "constant"}}
                first, _, batches, _ = execute(base / "first", cfg)
                self.assertEqual(batches.cursor, 8)
                second_cfg = cfg | {"epochs": 2, "resumeStatePath": str(first.state_path)}
                second, _, batches, _ = execute(base / "second", second_cfg)
                self.assertEqual((second.step, batches.cursor), (2 * first.step, 16))
                third_cfg = cfg | {"epochs": 3, "resumeStatePath": str(second.state_path)}
                third, _, batches, _ = execute(base / "third", third_cfg)
                self.assertEqual((third.step, batches.cursor), (3 * first.step, 24))
                self.assertEqual(decode(third.state_path)["scheduler"]["cursor"], third.step)
                if accumulation == 6:
                    paused, *_ = execute(base / "paused", second_cfg, {3: {"pause": {"requestId": "p"}}})
                    self.assertEqual(paused.status, "paused")
                    restored = second_cfg | {"resumeStatePath": str(paused.state_path)}
                    final, _, batches, _ = execute(base / "restored", restored)
                    self.assertEqual((final.step, batches.cursor), (second.step, 16))
                    for key, value in load_file(str(second.weights_path)).items():
                        self.assertTrue(torch.equal(value, load_file(str(final.weights_path))[key]))
                with self.assertRaisesRegex(ValueError, "does not match"):
                    execute(base / "changed", third_cfg, fingerprint="unrelated")
                with self.assertRaisesRegex(ValueError, "already finished"):
                    execute(base / "done", cfg | {"resumeStatePath": str(first.state_path)})

    def test_wrong_model_corrupt_state_and_weight_only_are_not_resume(self):
        cfg = config(5)
        pause, *_ = execute(self.root / "source", cfg, {2: {"pause": {"requestId": "a"}}})
        resume = cfg | {"resumeStatePath": str(pause.state_path)}
        with self.assertRaisesRegex(ValueError, "does not match"):
            execute(self.root / "wrong", resume, fingerprint="different-base")
        with self.assertRaisesRegex(ValueError, "complete state"):
            execute(self.root / "weight", cfg | {"resumeStatePath": str(pause.weights_path)})
        with self.assertRaisesRegex(ValueError, "mutually exclusive"):
            execute(self.root / "both", resume | {"initWeightsPath": str(pause.weights_path)})
        path = pause.state_path / "training.safetensors"
        with path.open("ab") as file:
            file.write(b"not a valid state")
        with self.assertRaisesRegex(ValueError, "integrity"):
            execute(self.root / "damaged", resume)

    def test_epoch_retry_before_pause_keeps_batch_and_step_cursors_aligned(self):
        for failure in ("partial_nan", "zero_grad"):
            with self.subTest(failure=failure):
                cfg = config() | {"horizonMode": "epochs", "epochs": 1, "gradAccum": 2}
                base = self.root / failure
                calls = 0

                def transient(model, batch, options):
                    nonlocal calls
                    calls += 1
                    value = compute_loss(model, batch, options)
                    if failure == "partial_nan" and calls == 2:
                        return value * float("nan")
                    if failure == "zero_grad" and calls <= 2:
                        return value * 0
                    return value

                paused, _, batches, _ = execute(base / "pause", cfg, {1: {"pause": {"requestId": "one"}}},
                                                 loss=transient)
                self.assertEqual((paused.status, paused.step, batches.cursor, calls), ("paused", 1, 2, 4))
                self.assertEqual(decode(paused.state_path)["micro"], 2)
                resume = cfg | {"resumeStatePath": str(paused.state_path)}
                result, _, batches, _ = execute(base / "finish", resume)
                self.assertEqual((result.status, result.step, batches.cursor), ("completed", 4, 8))

    def test_early_failure_never_claims_completion(self):
        for kind in ("detached", "zero", "nan", "raises"):
            with self.subTest(kind=kind):
                def broken(model, batch, cfg):
                    loss = compute_loss(model, batch, cfg)
                    if kind == "raises":
                        raise RuntimeError("deliberate failure")
                    if kind == "detached":
                        return loss.detach()
                    return loss * (0 if kind == "zero" else float("nan"))
                folder = self.root / kind
                stream = Events(folder)
                with self.assertRaises((ValueError, RuntimeError, FloatingPointError)):
                    train(config(3), model=tiny(), target_modules=TARGETS, batches=Batches(), compute_loss=broken,
                          run_dir=folder, fingerprint="synthetic", stream=stream)
                self.assertEqual(stream.records[-1]["status"], "failed")
                self.assertFalse(list((folder / "output").glob("*.safetensors")))
                self.assertFalse(any(x.get("status") == "completed" for x in stream.records))


if __name__ == "__main__":
    unittest.main()
