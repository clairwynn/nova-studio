"""Read the reviewed entry as data only. This check never imports an external pack."""
from __future__ import annotations

import ast
from .index import is_link
from ..model_packs.inspection.formats import read_header


def check_entry(raw, family, modality):
    if not isinstance(raw, bytes) or not 0 < len(raw) <= 256 * 1024 or modality not in ("video", "edit"):
        raise ValueError("invalid media adapter entry")
    tree = ast.parse(raw.decode("utf-8-sig"), filename="adapter.py")
    classes = [item for item in tree.body if isinstance(item, ast.ClassDef) and item.name == "Pack"]
    if len(classes) != 1 or not any(isinstance(base, ast.Name) and base.id == "BaseModelPack"
                                    for base in classes[0].bases):
        raise ValueError("expected Pack(BaseModelPack)")
    expected = {"pack_id": family, "modality": modality}
    required = {"load_components": (3, {"decision", "device"}),
                "build_batches": (3, {"components"}), "batch_loss": (4, {"components"}),
                "encode_text": (3, set()), "predict": (5, set()), "eligible": (2, set())}
    found = set()
    for item in classes[0].body:
        if isinstance(item, (ast.Assign, ast.AnnAssign)):
            targets = item.targets if isinstance(item, ast.Assign) else [item.target]
            for target in targets:
                if not isinstance(target, ast.Name) or target.id not in expected:
                    continue
                if (target.id in found or not isinstance(item.value, ast.Constant)
                        or item.value.value != expected[target.id]):
                    raise ValueError("media adapter identity mismatch")
                found.add(target.id)
        if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) or item.name not in required:
            continue
        count, keys = required[item.name]
        args = item.args
        if (item.name in found or item.decorator_list or not isinstance(item, ast.FunctionDef)
                or len(args.posonlyargs + args.args) != count or args.vararg or args.kwarg
                or {arg.arg for arg in args.kwonlyargs} != keys):
            raise ValueError("invalid media adapter signature")
        if item.name in ("build_batches", "batch_loss", "load_components") and not any(
                isinstance(node, ast.Return) and node.value is not None for node in ast.walk(item)):
            raise ValueError("media adapter method must return a value")
        found.add(item.name)
    if found != set(expected) | set(required):
        raise ValueError("incomplete media adapter interface")


def check_weights(source):
    """Ordinary extension-only discovery cannot prove a media adapter can consume a model."""
    weights = {path for _, path in source.inventory() if path.name.endswith(".safetensors")}
    if not weights:
        raise ValueError("missing media adapter weights")
    for path in weights:
        if is_link(path) or not path.is_file() or path.stat().st_nlink != 1:
            raise ValueError("expected an independent weight file")
        with path.open("rb") as stream:
            read_header(stream, path.stat().st_size, strict=True)
