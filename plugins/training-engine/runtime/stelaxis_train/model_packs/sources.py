"""Bind local component choices and an explicit variant decision to exact file content."""
from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import re

from .custom_source import inspect_custom_source
from .inspection import classify_artifact
from .inspection.inventory import SLOTS, ALIASES
from ..data.index import digest, is_link, hash_stream

REGISTERED_INSPECTORS = frozenset(("moss_image", "krea2", "anima"))
FAMILIES = ("moss_image", "krea2", "anima")
ALLOWED_MODALITIES = frozenset(("image", "video", "edit"))
_FAMILY_RE = re.compile(r"[a-z][a-z0-9_]{1,47}")
_DENY_FAMILIES = frozenset(("__proto__", "prototype", "constructor"))
_ACCEPTED = {"moss_image": ("base", "sft", "fp16_healed"), "krea2": ("raw",),
             "anima": ("base", "aesthetic", "preview")}


_CONFIG = {"config.json", "tokenizer_config.json", "tokenizer.json", "special_tokens_map.json",
           "scheduler_config.json", "generation_config.json", "added_tokens.json", "chat_template.jinja",
           "merges.txt", "spiece.model", "tokenizer.model", "vocab.json", "vocab.txt", "model_index.json",
           "modular_model_index.json", "preprocessor_config.json", "processor_config.json"}


def deployable(path):
    return not path.name.startswith(".") and (path.name in _CONFIG or
           path.name.endswith((".safetensors", ".index.json")))


def absolute(value):
    if not isinstance(value, (str, Path)) or not str(value).strip():
        raise ValueError("missing component location")
    path = Path(value)
    if (not path.is_absolute() or ".." in path.parts or
            any(is_link(p) for p in (path, *path.parents)) or path == Path(path.anchor)):
        raise ValueError("a local, non-linked asset path is required")
    return path.resolve(strict=True)


@dataclass(frozen=True)
class Source:
    family: str
    root: Path
    slots: dict[str, Path]

    def nested(self, name):
        if not self.root.is_dir():
            return None
        names = [name, *(alias for alias, role in ALIASES.items() if role == name)]
        matches = [self.root / key for key in names if (self.root / key).is_dir()]
        if len(matches) > 1:
            raise ValueError("ambiguous model component directory")
        return absolute(matches[0]) if matches else None

    def location(self, name):
        if name in self.slots:
            return self.slots[name]
        folder = self.nested(name)
        if folder:
            return folder
        if name == "transformer":
            return self.root
        raise ValueError("missing component location")

    def parts(self):
        # Bind exactly the same component roots that the inspector and loader use.
        main = self.nested("transformer")
        if main:
            for name in ("model_index.json", "modular_model_index.json"):
                if (self.root / name).exists():
                    yield name, self.root / name
        else:
            yield "transformer", self.root
        for role in sorted(SLOTS if main else SLOTS - {"transformer"}):
            folder = self.slots.get(role) or self.nested(role)
            if folder:
                yield role, folder

    def inventory(self):
        for label, path in self.parts():
            if path.is_dir():
                # The local loaders and weight-map scanner read immediate children only.
                # An unrelated backup subfolder must not join the digest or the upload.
                for item in sorted(path.iterdir()):
                    if is_link(item):
                        raise ValueError("linked files cannot be used in a training pack")
                    if item.is_file() and deployable(item):
                        yield label + "/" + item.name, item
            else:
                yield label, path
                if self.family == "moss_image" and label == "text_encoder":
                    yield "text_encoder/config.json", absolute(path.parent / "config.json")
                # A standalone shard/index binds all referenced files, not just the selected name.
                index = path if path.name.endswith(".index.json") else None
                if index is None and path.suffix == ".safetensors":
                    for other in path.parent.glob("*.index.json"):
                        if is_link(other) or other.stat().st_size > 16 * 1024**2:
                            raise ValueError("invalid shard index")
                        mapping = json.loads(other.read_text("utf-8")).get("weight_map", {})
                        if path.name in mapping.values():
                            if index:
                                raise ValueError("ambiguous shard index")
                            index = other
                if index:
                    if index != path:
                        yield label + "/index", index
                    names = json.loads(index.read_text("utf-8"))["weight_map"].values()
                    for member in sorted(set(names)):
                        if Path(member).name != member or "/" in member or "\\" in member or ":" in member:
                            raise ValueError("invalid shard reference")
                        yield label + "/" + member, absolute(index.parent / member)

    def fingerprint(self, verified_files=None):
        entries = []
        for label, path in self.inventory():
            if is_link(path) or not path.is_file():
                raise ValueError("invalid model component")
            before = path.stat()
            with path.open("rb") as stream:
                sha = hash_stream(stream)
            after = path.stat()
            if (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino):
                raise ValueError("model component changed during verification")
            if verified_files is not None:
                if not deployable(path) or before.st_nlink != 1:
                    raise ValueError("model transport requires standalone files")
                verified_files[path] = (before.st_size, sha)
            entries.append((label, before.st_size, sha))
        return digest([self.family, entries])


def registered_family(family, modality, execution=None, adapter_family=None):
    if modality not in ALLOWED_MODALITIES or execution == "catalog":
        raise ValueError("no registered inspection/runtime implementation for this model pack")
    candidate = adapter_family if adapter_family is not None else family
    if not isinstance(candidate, str) or not _FAMILY_RE.fullmatch(candidate) or candidate in _DENY_FAMILIES:
        raise ValueError("no registered inspection/runtime implementation for this model pack")
    if candidate in REGISTERED_INSPECTORS:
        if modality != "image" and execution != "adapter":
            raise ValueError("no registered inspection/runtime implementation for this model pack")
        return candidate
    if execution == "adapter":
        return candidate
    raise ValueError("no registered inspection/runtime implementation for this model pack")


def resolve_source(family: str, choices: dict[str, str], *, modality: str = "image",
                   execution: str | None = None) -> Source:
    family = registered_family(family, modality, execution)
    allowed = SLOTS | set(ALIASES) | {"repo", "pipeline", "model", "text_encoder_2", "auxiliary"}
    if not isinstance(choices, dict) or set(choices) - allowed:
        raise ValueError("unsupported model component role")
    paths = {}
    for role, value in choices.items():
        canonical = ALIASES.get(role, role)
        if canonical in ("pipeline", "model"):
            canonical = "repo"
        if canonical in paths:
            raise ValueError("duplicate component role")
        paths[canonical] = absolute(value)
    repo = paths.pop("repo", None)
    primary = paths.pop("transformer", None)
    if primary is None and repo is None:
        raise ValueError("missing model location")
    if repo and primary:
        for slot in SLOTS - {"transformer"}:
            if slot not in paths and (repo / slot).exists():
                paths[slot] = absolute(repo / slot)
    return Source(family, primary or repo, paths)


def required_directories(source: Source, layout: str, evidence=None):
    """Mirror the directories consumed by from_pretrained, before hashing and allocation."""
    slots = {"vae": "config.json", "text_encoder": "config.json", "tokenizer": None}
    if source.family == "anima":
        slots["t5_tokenizer"] = None
        if layout != "comfy_embedded_llm_adapter":
            slots.update(transformer="config.json", text_conditioner="config.json")
    evidence = evidence or {}
    if source.family == "moss_image" and evidence.get("moss_original_vae"):
        # Its fixed topology is checked from the header, not a sibling config.
        slots.pop("vae")
    gaps = []
    for role, config in slots.items():
        try:
            folder = source.location(role)
            if (source.family == "moss_image" and role == "text_encoder" and folder.is_file()
                    and evidence.get("moss_text_only")):
                cfg = absolute(folder.parent / "config.json")
                if not cfg.is_file() or cfg.stat().st_size > 2 * 1024**2:
                    gaps.append(role)
                continue
            if not folder.is_dir() or (config and not (folder / config).is_file()):
                gaps.append(role)
        except (OSError, ValueError):
            gaps.append(role)
    return gaps


def inspect(source: Source, decision: dict | None = None, *, verified_files=None):
    if source.family not in REGISTERED_INSPECTORS:
        return inspect_custom_source(source, deployable, decision, verified_files=verified_files)
    unverified = classify_artifact(source.root, asset_slots=source.slots, expected_family=source.family)
    if unverified["train_gate"].startswith("block_") or unverified["completeness"] != "complete":
        return unverified
    evidence = unverified.get("evidence", {})
    missing = required_directories(source, evidence.get("layout_variant", ""), evidence)
    if missing:
        return {**unverified, "can_train": False, "completeness": "missing_required_components",
                "train_gate": "block_missing_components", "missing_components": missing,
                "reason_codes": ["NEEDS_DIRECTORY_" + role.upper() for role in missing]}
    # The classifier also recognizes renamed or opaque checkpoints. Never authorize a
    # directory when a parsed weight is absent from the portable SafeTensors inventory.
    counted = unverified.get("evidence", {}).get("weight_files")
    if counted is not None:
        selected = {item for _, item in source.inventory() if item.name.endswith(".safetensors") and deployable(item)}
        if len(selected) != counted:
            return {**unverified, "can_train": False, "train_gate": "block_incompatible",
                    "reason_codes": ["WEIGHTS_NOT_IN_TRANSFER"]}
    key = source.fingerprint(verified_files)
    if decision is None:
        return {**unverified, "artifactSha256": key}
    if (not isinstance(decision, dict) or type(decision.get("schemaVersion")) is not int
            or decision["schemaVersion"] != 1 or decision.get("accepted") is not True
            or decision.get("family") != source.family or decision.get("artifactSha256") != key
            or decision.get("variant") not in _ACCEPTED[source.family]
            or not isinstance(decision.get("source"), str) or not decision["source"].strip()):
        raise ValueError("variant decision is missing or no longer matches the artifact")
    check = classify_artifact(source.root, asset_slots=source.slots, expected_family=source.family,
                              verified_variant=decision["variant"], verified_origin=decision.get("derivative"))
    return {**check, "artifactSha256": key, "confirmed": True}


def authorize(source: Source, decision: dict):
    result = inspect(source, decision)
    if not result.get("confirmed") or not (result["can_train"] or result["train_gate"] == "allow_with_warning"):
        raise ValueError("cannot train this artifact: " + ",".join(result.get("reason_codes", [])))
    return result


def transfer_plan(source, choices, decision):
    """Recheck the proof and return only files bound by the same content digest."""
    seen = {}
    report = inspect(source, decision, verified_files=seen)
    if not report.get("confirmed") or report.get("train_gate") not in ("allow_auto", "allow_with_warning"):
        raise ValueError("not authorized for training")
    files, roots = [], {}
    slots = {k: absolute(v) for k, v in choices.items()}
    for role, member in slots.items():
        roots[role] = role if member.is_dir() else role + "/" + member.name
    for item, (size, sha) in seen.items():
        # Explicit component choices take precedence over a parent repository.
        candidates = [(m == item, len(m.parts), k, m) for k, m in slots.items()
                      if (item.is_relative_to(m) if m.is_dir() else item.parent == m.parent)]
        if not candidates:
            raise ValueError("unbound model component")
        encoder = slots.get("text_encoder")
        if (source.family == "moss_image" and encoder and encoder.is_file()
                and item == encoder.parent / "config.json"):
            key, selected = "text_encoder", encoder
        else:
            _, _, key, selected = max(candidates)
        relative = item.relative_to(selected if selected.is_dir() else selected.parent)
        if not size or len(relative.parts) > 16 or any(p.startswith('.') for p in relative.parts):
            raise ValueError("invalid component path")
        files.append(dict(localPath=str(item), relative=key + "/" + relative.as_posix(), bytes=size, sha256=sha))
    if not files or len(files) > 4096:
        raise ValueError("invalid model inventory size")
    report["transfer"] = {"roots": roots, "files": files}
    return report
