"""Exercise production framing on actual bytes, independently of large models."""
from __future__ import annotations

import io
import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "runtime"))
from stelaxis_train.model_packs.inspection import classify_artifact
from stelaxis_train.model_packs.inspection.formats import HEADER_LIMIT, Rejected, read_header
from stelaxis_train.model_packs.inspection.inventory import collect


def envelope(obj: dict | str, payload: bytes = b"") -> bytes:
    raw = (obj if isinstance(obj, str) else json.dumps(obj)).encode("utf-8")
    raw += b" " * (-len(raw) % 8)
    return struct.pack("<Q", len(raw)) + raw + payload


def record(shape: list, start: int, end: int) -> dict:
    return {"dtype": "F32", "shape": shape, "data_offsets": [start, end]}


def write_shard(path: Path, key: str) -> None:
    path.write_bytes(envelope({key: record([2], 0, 8)}, struct.pack("<ff", 1.0, -0.5)))


class WeightRecords(unittest.TestCase):
    def test_valid_binary(self):
        data = envelope({"tensor": record([2], 0, 8), "bias": record([], 8, 12)}, struct.pack("<fff", 1, 2, 3))
        stream = io.BytesIO(data)
        info = read_header(stream, len(data), True)
        self.assertEqual(stream.tell(), len(data) - 12)
        self.assertEqual(info.size, 12)
        self.assertFalse(info.stub)
        self.assertEqual(info.tensors["tensor"].shape, (2,))

    def test_reject_unbacked_sizes_or_ranges(self):
        cases = [
            envelope({"tensor": record([3], 0, 8)}, bytes(8)),
            envelope({"tensor": record([2], 0, 8)}, bytes(7)),
            envelope({"tensor": record([2], 0, 8)}, bytes(9)),
            envelope({"a": record([2], 0, 8), "b": record([1], 4, 8)}, bytes(8)),
            envelope({"a": record([1], 0, 4), "b": record([1], 8, 12)}, bytes(12)),
            envelope({"a": record([1], 4, 8)}, bytes(8)),
            envelope({"a": record([True], 0, 4)}, bytes(4)),
            envelope({"a": record(["1"], 0, 4)}, bytes(4)),
            envelope({"a": record([-1], 0, 4)}, bytes(4)),
            envelope({"a": record([1], 0, 4) | {"dtype": "unverified"}}, bytes(4)),
            envelope('{"a": {}, "a": {}}'),
            envelope({"__metadata__": {"variant": 42}, "a": record([1], 0, 4)}, bytes(4)),
            struct.pack("<Q", HEADER_LIMIT + 1),
        ]
        for i, data in enumerate(cases):
            with self.subTest(case=i), self.assertRaises(Rejected):
                read_header(io.BytesIO(data), len(data), True)

    def test_header_only_requires_explicit_experiment_mode(self):
        data = envelope({"tensor": record([1024], 0, 0)})
        with self.assertRaisesRegex(Rejected, "HEADER_ONLY_STUB_NOT_RUNNABLE"):
            read_header(io.BytesIO(data), len(data), True)
        self.assertTrue(read_header(io.BytesIO(data), len(data), False).stub)


class LocalInventory(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.index = self.root / "model.safetensors.index.json"
        self.mapping = {"first": "part1.safetensors", "last": "part2.safetensors"}

    def manifest(self, mapping=None, size=16):
        self.index.write_text(json.dumps({"metadata": {"total_size": size},
                                          "weight_map": self.mapping if mapping is None else mapping}), encoding="utf-8")

    def two(self):
        self.manifest()
        for key, name in self.mapping.items():
            write_shard(self.root / name, key)

    def test_actual_shards_required_and_disjoint(self):
        self.two()
        for target in [self.root, self.index, self.root / self.mapping["first"]]:
            manifest = collect(target, None, True)
            self.assertEqual(manifest.total_bytes, 16)
            self.assertEqual(manifest.shards, 2)
            self.assertEqual(manifest.total_names, 2)
            self.assertEqual(set(manifest.tensors("transformer")), set(self.mapping))
            self.assertEqual(classify_artifact(target)["train_gate"], "block_incompatible")

    def test_index_only_and_partial(self):
        self.manifest()
        for key, name in self.mapping.items():
            for target in [self.root, self.index]:
                result = classify_artifact(target)
                self.assertIn("MISSING_WEIGHT_SHARD", result["reason_codes"])
                self.assertEqual(result["missing_components"], ["transformer"])
                self.assertFalse(result["can_train"])
            write_shard(self.root / name, key)

    def test_mismatched_assignment(self):
        self.two()
        self.manifest(dict(zip(self.mapping, reversed(list(self.mapping.values())))))
        self.assertIn("SHARD_KEY_MISMATCH", classify_artifact(self.root)["reason_codes"])

    def test_selecting_a_shard_keeps_its_declared_dependencies(self):
        self.manifest()
        first = self.root / self.mapping["first"]
        write_shard(first, "first")
        self.assertIn("MISSING_WEIGHT_SHARD", classify_artifact(first)["reason_codes"])

    def test_missing_component_shard(self):
        self.two()
        te = self.root / "text_encoder"
        te.mkdir()
        (te / self.index.name).write_bytes(self.index.read_bytes())
        result = classify_artifact(self.root)
        self.assertEqual(result["missing_components"], ["text_encoder"])
        self.assertEqual(result["train_gate"], "block_missing_components")

    def test_entire_manifest_must_match(self):
        self.two()
        self.manifest(size=15)
        self.assertIn("SHARD_SIZE_MISMATCH", classify_artifact(self.root)["reason_codes"])

    def test_no_extra_file_with_unrelated_name(self):
        self.two()
        write_shard(self.root / "other-variant.dat", "unrelated")
        self.assertIn("UNINDEXED_WEIGHT_FILE", classify_artifact(self.root)["reason_codes"])

    def test_bad_references_are_rejected_before_use(self):
        for name in ("../part", "./part", "C:part", "/part", "a/b", "a\\b", "x.", "..", "", None):
            self.manifest({"a": name})
            with self.subTest(name=name):
                result = classify_artifact(self.index)
                self.assertIn("INVALID_SHARD_REFERENCE", result["reason_codes"])
                self.assertFalse(result["can_train"])

    def test_duplicate_name_or_bad_index(self):
        self.index.write_bytes(b'{"weight_map":{"first":"one","first":"two"}}')
        self.assertIn("DUPLICATE_JSON_KEY", classify_artifact(self.root)["reason_codes"])
        self.manifest({})
        self.assertIn("INVALID_SHARD_INDEX", classify_artifact(self.root)["reason_codes"])

    def test_json_config_does_not_supply_weights(self):
        path = self.root / "model_index.json"
        path.write_text('{"_class_name":"Krea2Pipeline","is_distilled":false}', encoding="utf-8")
        result = classify_artifact(self.root, verified_variant="raw")
        self.assertEqual(result["train_gate"], "block_missing_components")
        self.assertEqual(result["evidence"]["weight_files"], 0)

    def test_corrupt_or_opaque_weights(self):
        path = self.root / "unknown.dat"
        for data in (b"PK\x03\x04unknown", b"GGUF", b"\x80\x04unsafe", bytes(12)):
            path.write_bytes(data)
            result = classify_artifact(path)
            self.assertEqual(result["train_gate"], "block_corrupt_or_suspicious")
            self.assertNotIn(str(path), repr(result))

    def test_weight_names_are_not_family_evidence(self):
        a = self.root / "moss-image-raw.dat"
        b = self.root / "anima-turbo.safetensors"
        write_shard(a, "first")
        b.write_bytes(a.read_bytes())
        self.assertEqual(classify_artifact(a), classify_artifact(b))
        self.assertEqual(classify_artifact(a)["family"], "unknown")

    def test_input_types_are_not_truthiness_flags(self):
        for flag in (1, None, "true", "false", 0):
            result = classify_artifact(self.root, strict_production=flag)
            self.assertEqual(result["reason_codes"], ["INVALID_INSPECTION_MODE"])


if __name__ == "__main__":
    unittest.main()
