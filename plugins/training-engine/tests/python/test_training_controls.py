"""Check user-visible command behavior independently of the network fixtures."""
import io
import json
import random
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from training_fixture import Batches, Events, TARGETS, config, compute_loss, execute, np, tiny, torch, train
from stelaxis_train.control import Inbox
from stelaxis_train.telemetry import Telemetry, parse_command

SAMPLE = {"requestId": "preview", "prompt": "test", "steps": 3, "guidanceScale": 1.0, "width": 64, "height": 64}


class Controls(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.run = Path(work.name)

    def test_automatic_tag_statistics_cannot_block_a_checkpoint_or_publish_sensitive_text(self):
        from types import SimpleNamespace
        from safetensors import safe_open
        from stelaxis_train.validation import tag_frequency
        caption = "sky, a chocolate cookie, token=private-fixture, " + "hf_" + "q" * 20
        rows = [SimpleNamespace(group=0, path="fixture", caption=caption)]
        self.assertEqual(len(json.loads(tag_frequency(rows))["dataset_1"]), 4)
        with self.assertWarnsRegex(RuntimeWarning, "3") as warning:
            safe = tag_frequency(rows, for_export=True)
        self.assertNotIn("private-fixture", str(warning.warning))
        self.assertEqual(json.loads(safe), {"dataset_1": {"sky": 1}})
        self.assertEqual(rows[0].caption, caption)
        mixed = [SimpleNamespace(group=0, path="example", caption="https://example.com, user@example.com")]
        with self.assertWarnsRegex(RuntimeWarning, "合并"):
            self.assertEqual(tag_frequency(mixed, for_export=True), "{}")
        cfg = config(4)
        cfg["saving"].update(embedTagFrequency=True, metadata={"ss_tag_frequency": safe, "artist": "fixture"})
        result, *_ = execute(self.run / "pause", cfg, {1: {"pause": {"requestId": "save"}}})
        self.assertEqual(result.status, "paused")
        self.assertTrue((result.state_path / "state_manifest.json").is_file())
        with safe_open(str(result.weights_path), framework="pt") as archive:
            self.assertEqual(archive.metadata()["ss_tag_frequency"], safe)
            self.assertEqual(archive.metadata()["artist"], "fixture")
        cfg["saving"]["metadata"]["description"] = "token=private-fixture"
        with self.assertRaisesRegex(ValueError, "sensitive"):
            execute(self.run / "blocked", cfg)

    def test_oversize_generated_statistics_leave_the_rest_of_the_export_intact(self):
        from safetensors import safe_open
        cfg = config(3)
        stats = json.dumps({"dataset_1": {"x" * (1 << 20): 1}})
        cfg["saving"].update(embedTagFrequency=True, metadata={"ss_tag_frequency": stats, "artist": "fixture"})
        with self.assertWarnsRegex(RuntimeWarning, "标签频率"):
            result, *_ = execute(self.run / "large", cfg)
        with safe_open(str(result.weights_path), framework="pt") as archive:
            self.assertNotIn("ss_tag_frequency", archive.metadata())
            self.assertEqual(archive.metadata()["artist"], "fixture")

    def test_ignore_temporary_files_drop_invalid_payload_and_deduplicate(self):
        events = Events(self.run)
        path = self.run / "control"
        queue = Inbox(path, Telemetry(events), [])
        (path / "pause.tmp").write_text('{"requestId":"not-published"}', encoding="utf-8")
        (path / "patch_params.json").write_text('{"requestId":"bad","batchSize":5}', encoding="utf-8")
        self.assertEqual(queue.claim(1), [])
        self.assertEqual(events.records[-1]["controlAck"]["status"], "rejected")
        (path / "pause.tmp").replace(path / "pause.json")
        loaded = queue.claim(2)
        self.assertEqual([cmd.kind for cmd in loaded], ["pause"])
        queue.ack(loaded[0], 2)
        (path / "save_now.json").write_text('{"requestId":"not-published"}', encoding="utf-8")
        self.assertEqual(Inbox(path, Telemetry(events), []).claim(3), [])
        self.assertEqual(events.records[-1]["controlAck"]["status"], "duplicate")

    def test_invalid_geometry_is_acknowledged_without_poisoning_next_request(self):
        events = Events(self.run)
        path = self.run / "control"
        queue = Inbox(path, Telemetry(events), [])
        for width in (63, 65, 8193, 16384):
            rid = "invalid-" + str(width)
            (path / "sample_now.json").write_text(json.dumps(dict(SAMPLE, width=width, requestId=rid)))
            self.assertEqual(queue.claim(1), [])
            self.assertEqual(events.records[-1]["controlAck"],
                             {"kind":"sample_now", "status":"rejected", "requestId":rid})
        (path / "sample_now.json").write_text(json.dumps(dict(SAMPLE, width=8192)))
        request, = queue.claim(2)
        self.assertEqual(request.values["width"], 8192)

    def test_sample_now_accepts_optional_extensions_and_rejects_invalid_values(self):
        events = Events(self.run)
        path = self.run / "control"
        queue = Inbox(path, Telemetry(events), [])
        extended = dict(SAMPLE, requestId="ext-ok", negativePrompt="low quality", seed=1234, sampler="flowmatch_euler")
        (path / "sample_now.json").write_text(json.dumps(extended), encoding="utf-8")
        request, = queue.claim(1)
        self.assertEqual(request.values["negativePrompt"], "low quality")
        self.assertEqual(request.values["seed"], 1234)
        self.assertEqual(request.values["sampler"], "flowmatch_euler")
        (path / "sample_now.json").write_text(json.dumps(dict(SAMPLE, requestId="ext-null-seed", seed=None)), encoding="utf-8")
        request_null, = queue.claim(2)
        self.assertIsNone(request_null.values["seed"])
        for idx, bad in enumerate((
            {"sampler": "dpm_invalid"},
            {"seed": -1},
            {"seed": 2147483648},
            {"seed": True},
            {"negativePrompt": "bad\x00prompt"},
        )):
            rid = f"ext-bad-{idx}"
            (path / "sample_now.json").write_text(json.dumps(dict(SAMPLE, requestId=rid, **bad)), encoding="utf-8")
            self.assertEqual(queue.claim(3 + idx), [])
            self.assertEqual(events.records[-1]["controlAck"],
                             {"kind": "sample_now", "status": "rejected", "requestId": rid})

    def test_host_receipts_cannot_cause_deletion(self):
        from stelaxis_train.checkpoints import Saved
        from stelaxis_train.checkpoints.retention import host_pruned
        file = self.run / "output" / "model.safetensors"
        file.parent.mkdir()
        file.write_bytes(b"original")
        item = Saved(file, None, "a"*64, None)
        target = self.run / "control" / "retired" / (item.weights_sha256 + ".json")
        target.parent.mkdir(parents=True)
        target.write_text(json.dumps({"name":file.name,"sha":item.weights_sha256,"state":None}))
        self.assertFalse(host_pruned(item))
        self.assertTrue(file.exists())
        file.unlink()
        self.assertTrue(host_pruned(item))
        target.write_text("{}")
        self.assertFalse(host_pruned(item))

    def test_invalid_inputs_cannot_escape_via_telemetry(self):
        for data in (b'{"requestId":"id","lr":NaN}', b'{"a":{"constructor":0}}', b'{"a":{"prototype":[]}}',
                     b'{"nested":[{"__proto__":0}]}', b'{"lr":1,"lr":2}', bytes(65537), b'[]'):
            with self.assertRaises(ValueError):
                parse_command(data)
        sink = io.StringIO()
        telemetry = Telemetry(sink)
        with self.assertRaises(ValueError):
            telemetry.emit(record={"__proto__": "x"})
        with self.assertRaises(ValueError):
            telemetry.emit(loss=float("inf"))
        with self.assertRaises(ValueError):
            telemetry.emit(name="测" * 22000)
        self.assertEqual(sink.getvalue(), "")

    def test_unconfirmed_claims_do_not_execute_twice(self):
        path = self.run / "control"
        stream = Events(self.run)
        queue = Inbox(path, Telemetry(stream), [])
        request = json.dumps(SAMPLE)
        (path / "sample_now.json").write_text(request, encoding="utf-8")
        self.assertEqual(len(queue.claim(5)), 1)
        recovered = Inbox(path, Telemetry(stream), [])
        self.assertEqual(stream.records[-1]["controlAck"]["status"], "unconfirmed")
        (path / "sample_now.json").write_text(request, encoding="utf-8")
        self.assertEqual(recovered.claim(6), [])
        self.assertEqual(stream.records[-1]["controlAck"]["status"], "duplicate")

    def test_new_job_does_not_resume_from_initial_weights(self):
        cfg = config(4)
        previous, *_ = execute(self.run / "prior", cfg)
        starts_over = cfg | {"steps": 2, "initWeightsPath": str(previous.weights_path)}
        current, _, batch, stream = execute(self.run / "fresh", starts_over)
        self.assertEqual((current.step, batch.cursor, len(stream.losses)), (2, 4, 2))
        self.assertFalse(any(r.get("resumed") for r in stream.records))
        with self.assertRaisesRegex(ValueError, "already finished"):
            execute(self.run / "done", cfg | {"resumeStatePath": str(previous.state_path)})

    def test_failure_to_write_sample_does_not_acknowledge_or_pause(self):
        cfg = config(3)
        stream = Events(self.run, {2: {"sample_now": SAMPLE, "pause": {"requestId": "stop"}}})
        with self.assertRaisesRegex(ValueError, "sample output missing"):
            train(cfg, model=tiny(), batches=Batches(), target_modules=TARGETS, compute_loss=compute_loss,
                  run_dir=self.run, fingerprint="synthetic", sample=lambda *_: None, stream=stream)
        self.assertFalse(any(e.get("paused") or e.get("controlAck") for e in stream.records))
        self.assertEqual(stream.records[-1]["status"], "failed")

    def test_rng_restored_after_training_and_sampling(self):
        py, numpy, torch_cpu = random.getstate(), np.random.get_state(), torch.get_rng_state()
        cfg = config(4)
        _, _, a, events = execute(self.run / "preview", cfg, {2: {"sample_now": SAMPLE}})
        _, _, b, baseline = execute(self.run / "baseline", cfg)
        self.assertEqual(events.losses, baseline.losses)
        self.assertEqual(a.draws, b.draws)
        self.assertEqual(py, random.getstate())
        self.assertTrue(np.array_equal(numpy[1], np.random.get_state()[1]))
        self.assertTrue(torch.equal(torch_cpu, torch.get_rng_state()))

    def test_epoch_horizon_handles_partial_accumulation(self):
        cfg = config() | {"horizonMode": "epochs", "epochs": 1, "gradAccum": 3}
        result, model, batches, _ = execute(self.run, cfg)
        self.assertEqual((result.step, model.forwards, batches.cursor), (3, 8, 8))

    def test_weightless_control_and_sensitive_metadata_do_not_publish(self):
        cfg = config(2)
        cfg["saving"]["metadata"] = {"Authorization": "synthetic test value"}
        with self.assertRaisesRegex(ValueError, "sensitive"):
            execute(self.run, cfg)
        self.assertFalse(list((self.run / "output").glob("*.safetensors")))

    def test_memory_only_state_was_not_reported_as_success(self):
        cfg = config(4)
        result, _, _, events = execute(self.run, cfg, {2: {"pause": {"requestId": "barrier"}}})
        manifest = json.loads((result.state_path / "state_manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(set(manifest["files"]), {"training.safetensors", "state.json"})
        self.assertEqual(manifest["reason"], "pause")
        self.assertEqual(manifest["step"], 2)
        state = next(i for i, row in enumerate(events.records) if row.get("statePath"))
        ack = next(i for i, row in enumerate(events.records) if row.get("controlAck"))
        self.assertLess(state, ack)
        self.assertTrue(events.records[-1]["paused"])

    def test_retention_only_after_ack_never_prunes_manual_or_final(self):
        for ack in (False, True):
            with self.subTest(ack=ack):
                root = self.run / str(ack)
                cfg = config(6)
                cfg["saving"].update(saveState=True, saveEverySteps=1, maxSavesToKeep=2)
                stream = Events(root, {2: {"save_now": {"requestId": "pinned"}}})
                result = train(cfg, model=tiny(), target_modules=TARGETS, batches=Batches(), compute_loss=compute_loss,
                               run_dir=root, fingerprint="tiny", stream=stream,
                               can_prune=(lambda snapshot: True) if ack else None)
                output = root / "output"
                kept = set()
                for folder in (output / "state").iterdir():
                    doc = json.loads((folder / "state_manifest.json").read_text(encoding="utf-8"))
                    kept.add(doc["step"])
                    self.assertTrue((output / doc["checkpoint"]["name"]).is_file())
                self.assertEqual(kept, {2, 4, 5, 6} if ack else set(range(1, 7)))
                self.assertEqual(len(list(output.glob("*.safetensors"))), len(kept) * 2)
                self.assertEqual(result.deferred_retention, 0 if ack else 2)

    def test_retention_does_not_remove_an_unexpected_or_modified_file(self):
        cfg = config(4)
        cfg["saving"].update(saveState=True, saveEverySteps=1, maxSavesToKeep=1)
        changed = []

        def confirm(snapshot):
            if not changed:
                changed.append(snapshot)
                (snapshot.state / "another-artifact.txt").write_text("keep me", encoding="utf-8")
            return True

        result = train(cfg, model=tiny(), target_modules=TARGETS, batches=Batches(), compute_loss=compute_loss,
                       run_dir=self.run, fingerprint="tiny", stream=Events(self.run), can_prune=confirm)
        self.assertEqual(result.deferred_retention, 1)
        self.assertTrue(changed[0].weights.is_file())
        self.assertTrue((changed[0].state / "another-artifact.txt").is_file())

    def test_walk_seed_increments_across_prompts_and_steps(self):
        from PIL import Image
        for walk, expected in (
            (True, [2147483647, 0, 1, 2]),
            (False, [2147483645, 2147483645, 2147483645, 2147483645]),
        ):
            with self.subTest(walkSeed=walk):
                seen = []
                def record_sample(_model, options, path):
                    seen.append(options["seed"])
                    Image.new("RGB", (options["width"], options["height"])).save(path, format="PNG")
                cfg = config(4)
                cfg["sampling"].update(enabled=True, every=2, prompts=["p0", "p1"],
                                       seed=2147483645, walkSeed=walk, width=64, height=64)
                root = self.run / f"walk-{walk}"
                train(cfg, model=tiny(), target_modules=TARGETS, batches=Batches(), compute_loss=compute_loss,
                      run_dir=root, fingerprint="synthetic", sample=record_sample, stream=Events(root))
                self.assertEqual(seen, expected)


if __name__ == "__main__":
    unittest.main()
