"""Prefetch must be reproducible and cache hits must skip image I/O and encoders."""
from pathlib import Path
from types import SimpleNamespace
from tempfile import TemporaryDirectory
from threading import current_thread, Event
from unittest import TestCase
from unittest.mock import patch
from PIL import Image

from training_fixture import torch
from stelaxis_train.data import stream
from stelaxis_train.data.cache import TensorCache
from stelaxis_train.data.features import FeatureReader
from stelaxis_train.model_packs.conditioning import TextCond


class TestFeaturePipeline(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for i in range(6):
            p = self.root / f"{i}.png"
            Image.new("RGB", (32, 32), (i * 20, 4, 222)).save(p)
            p.with_suffix(".txt").write_text("item " + ("token " * (i+1)), encoding="utf8")
        self.cfg = dict(datasets=[dict(localPath=str(self.root), resolution=[32], flipAug=True)],
                        bucketing={"enabled": False}, batchSize=2, seed=31,
                        runtime=dict(numWorkers=2, prefetchFactor=1),
                        caching=dict(cacheLatents=True, cacheTextEmbeddings=True))
        self.host = current_thread()
        self.encoded = []

    def encode_latents(self, batch, modules):
        self.assertIs(self.host, current_thread())
        self.encoded.append("image")
        return torch.nn.functional.avg_pool2d(batch.pixels, 4)

    def encode_text(self, prompts, modules):
        self.assertIs(self.host, current_thread())
        self.encoded.append("text")
        n = len(prompts[0].split())
        return TextCond(torch.full((1, n, 8), n), torch.ones(1, n, dtype=torch.bool))

    def batches(self, *, cached=True):
        rows = stream.ImageBatches(self.cfg)
        self.addCleanup(rows.close)
        if cached:
            modules = SimpleNamespace(vae=torch.nn.Identity(), device=torch.device("cpu"),
                trainable=SimpleNamespace(text_encoder=torch.nn.Identity()),
                cache=TensorCache("toy", self.root / "features", limit_bytes=0))
            rows.features = FeatureReader(self.cfg, self, modules)
        return rows

    def test_disk_hits_rebatch_and_restore_never_decode(self):
        b = self.batches()
        b.features.warm(b)
        self.assertEqual(self.encoded.count("image"), 12)
        self.assertEqual(self.encoded.count("text"), 6)
        self.encoded.clear()
        restored = self.batches()
        with patch.object(stream, "_pixels", side_effect=AssertionError("unexpected image read")):
            next(b)
            state = b.state_dict()
            before = next(b)
            next(restored)
            next(restored)
            restored.load_state_dict(state)
            after = next(restored)
            self.assertEqual(before.image_ids, after.image_ids)
            torch.testing.assert_close(before.cached_latents, after.cached_latents)
            torch.testing.assert_close(before.cached_text["embeds"], after.cached_text["embeds"])
            self.assertEqual(before.cached_text["mask"].sum(1).tolist(),
                             [len(caption.split()) for caption in before.captions])
            self.assertEqual(before.masks.shape, (2, 1, 8, 8))
            for _ in range(5):
                self.assertEqual(len(next(restored).captions), 2)
        self.assertEqual(self.encoded, [])

    def test_reader_miss_never_encodes_in_pool(self):
        batch = next(self.batches())
        self.assertEqual(len(self.encoded), 4)
        self.assertEqual(batch.pixels.numel(), 0)
        self.assertEqual(batch.cached_latents.shape, (2, 3, 8, 8))

    def test_prefetch_reads_ahead_without_advancing_checkpoint(self):
        b = self.batches(cached=False)
        later = {b.items[i].path for i in b._order[1]}
        flag = Event()
        real = stream._pixels

        def observe(item, *args, **kw):
            if item.path in later:
                flag.set()
            return real(item, *args, **kw)

        with patch.object(stream, "_pixels", side_effect=observe):
            first = next(b)
            self.assertTrue(flag.wait(10))
            self.assertEqual(b.state_dict()["position"], 1)
            self.assertEqual(len(b._queued), 1)
            b.close()
            self.assertFalse(b._queued)
        self.cfg["runtime"]["numWorkers"] = 0
        other = next(self.batches(cached=False))
        self.assertEqual(first.captions, other.captions)
        torch.testing.assert_close(first.pixels, other.pixels)

    def test_raw_process_loader_matches_serial_after_resume(self):
        self.cfg["caching"]["cacheLatents"] = False
        self.cfg["runtime"]["numWorkers"] = 1
        source = self.batches(cached=False)
        self.assertEqual(source.process_count, 1)
        next(source)
        state = source.state_dict()
        expected = next(source)
        source.close()
        self.cfg["runtime"]["numWorkers"] = 0
        restored = self.batches(cached=False)
        restored.load_state_dict(state)
        actual = next(restored)
        torch.testing.assert_close(expected.pixels, actual.pixels)
        self.assertEqual(expected.captions, actual.captions)

    def test_random_transforms_bypass_prepass_and_cache(self):
        self.cfg["datasets"][0].update(randomCrop=True, colorAug=True, tokenDropout=0.2)
        source = self.batches()
        source.features.warm(source)
        self.assertEqual(self.encoded, [])
        row = next(source)
        self.assertEqual(row.cached_latents.shape, (2, 3, 8, 8))
        self.assertEqual(len(self.encoded), 4)
        self.assertEqual(source.features.cache.hits, 0)
        self.assertEqual(source.features.cache.misses, 0)

    def test_validation_album_is_excluded_and_duplicate_pixels_rejected(self):
        from stelaxis_train.validation import split_albums, tag_frequency
        import json
        folder = self.root / "holdout"
        folder.mkdir()
        image = folder / "held.png"
        Image.new("RGB", (32, 32), (52, 44, 76)).save(image)
        image.with_suffix(".txt").write_text("held, tag")
        self.cfg["datasets"][0].update(id="train", resolution=[32,48])
        self.cfg["datasets"].append(dict(id="val", localPath=str(folder), resolution=[32]))
        self.cfg["validationDataset"] = "val"
        self.cfg["runtime"]["numWorkers"] = 0
        # Use separate non-overlapping directories, as the collector does.
        training = self.root / "train"
        training.mkdir()
        for member in self.root.glob("*.*"):
            member.rename(training / member.name)
        self.cfg["datasets"][0]["localPath"] = str(training)
        source, evaluation = split_albums(self.cfg, 16)
        self.assertEqual(len(evaluation.items), 1)
        counts = json.loads(tag_frequency(source.items))
        self.assertEqual(sum(counts["dataset_1"].values()), 6)
        self.assertNotIn("held", counts["dataset_1"])
        image.write_bytes((training / "0.png").read_bytes())
        with self.assertRaisesRegex(ValueError, "overlap"):
            split_albums(self.cfg, 16)
