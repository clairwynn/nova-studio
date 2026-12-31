"""Read only host-generated job inputs. Executable hooks and scripts belong to the host."""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
import json
import math
from pathlib import Path
import re

BASE = Path(__file__).resolve().parent
BUILTIN_PACK_IDS = frozenset(("krea2", "moss_image", "anima"))
_KEY = re.compile(r"[a-z0-9][a-z0-9_-]{0,79}")
_FAMILY = re.compile(r"[a-z][a-z0-9_]{1,47}")
_RESERVED = re.compile(r"(?:con|nul|prn|aux|com[1-9]|lpt[1-9])")
_DENY = {"__proto__", "prototype", "constructor"}
_FIELDS = set("""schemaVersion jobName mode outputFormat seed deterministic triggerWord horizonMode
steps epochs batchSize gradAccum resumeStatePath initWeightsPath datasets validationDataset hooks extraArgs modelPackId
modelOverridePath assets packOptions resolution network bucketing caching optimizer scheduler diffusion runtime
sampling saving""".split())


def _unique(items):
    obj = {}
    for key, value in items:
        if key in obj or key in _DENY:
            raise ValueError("invalid or repeated JSON key")
        obj[key] = value
    return obj


def _check(obj, depth=0):
    if depth > 32:
        raise ValueError("configuration nesting limit exceeded")
    if isinstance(obj, (dict, list)):
        for item in obj.values() if isinstance(obj, dict) else obj:
            _check(item, depth+1)
    elif isinstance(obj, float) and not math.isfinite(obj):
        raise ValueError("unexpected non-finite value")
    elif isinstance(obj, str) and "\x00" in obj:
        raise ValueError("invalid text")


def local(path, *, file=False):
    p = Path(path)
    if not p.is_absolute() or ".." in p.parts or p == Path(p.anchor):
        raise ValueError("an absolute local path is required")
    for part in (p, *p.parents):
        if part.is_symlink() or getattr(part, "is_junction", lambda: False)():
            raise ValueError("linked inputs are not supported")
    if p.resolve(strict=True) != p or not (p.is_file() if file else p.is_dir()):
        raise ValueError("invalid file type or linked path")
    return p


def read_object(path, limit=2 << 20):
    p = local(path, file=True)
    with p.open("rb") as handle:
        data = handle.read(limit+1)
    if not 0 < len(data) <= limit:
        raise ValueError("invalid job document size")
    result = json.loads(data.decode("utf-8-sig"), object_pairs_hook=_unique)
    if not isinstance(result, dict):
        raise ValueError("expected JSON object")
    _check(result)
    return result


def validate(cfg: dict, *, inspect=False):
    if (type(cfg.get("schemaVersion")) is not int or cfg["schemaVersion"] != 3
            or cfg.get("mode") != "engine" or set(cfg) - _FIELDS):
        raise ValueError("expected compiled engine configuration v3")
    pack = cfg.get("modelPackId")
    if not isinstance(pack, str) or not _KEY.fullmatch(pack) or pack in _DENY or _RESERVED.fullmatch(pack):
        raise ValueError("invalid model pack identifier")
    for section in ("optimizer", "runtime", "network", "diffusion", "scheduler", "bucketing",
                    "caching", "sampling", "saving", "packOptions"):
        if not isinstance(cfg.get(section, {}), dict):
            raise ValueError(f"invalid {section}")
    if cfg.get("assets") or cfg.get("modelOverridePath"):
        raise ValueError("model locations must come from the host asset inventory")
    if cfg.get("extraArgs"):
        raise ValueError("extra arguments are available only for custom scripts")
    if cfg.get("hooks") or cfg.get("saving", {}).get("postExportCommand"):
        raise ValueError("hooks must run in the approved host executor")
    if cfg.get("initWeightsPath") and cfg.get("resumeStatePath"):
        raise ValueError("select initialization or full resume")
    if inspect:
        return
    items = cfg.get("datasets")
    if not isinstance(items, list) or not items or any(not isinstance(d, dict) for d in items):
        raise ValueError("missing dataset inventory")
    for key in ("steps", "epochs", "batchSize", "gradAccum"):
        if key in cfg and (type(cfg[key]) is not int or cfg[key] <= 0):
            raise ValueError(f"invalid {key}")
    lr = cfg.get("optimizer", {}).get("lr", 1e-4)
    if type(lr) not in (int, float) or not math.isfinite(lr) or lr <= 0:
        raise ValueError("invalid learning rate")


@dataclass(frozen=True)
class Job:
    root: Path
    config: dict
    assets: dict
    family: str
    pack_dir: Path
    pack_digest: str
    decision: dict | None
    pack_alignment: int = 16
    modality: str = "image"
    execution: str | None = None
    media_digests: tuple[str, ...] = ()


def pack_digest(folder: Path):
    result = []
    total = 0
    types = {".json", ".py", ".yaml", ".yml", ".toml", ".csv", ".txt", ".md", ".rst"}
    for item in sorted(folder.rglob("*")):
        rel = item.relative_to(folder)
        if item.is_symlink() or getattr(item, "is_junction", lambda: False)():
            raise ValueError("linked pack entry")
        if item.is_dir() or "__pycache__" in rel.parts:
            continue
        before = item.stat()
        total += before.st_size
        if (not item.is_file() or before.st_nlink != 1 or total > 100 << 20 or len(result) >= 4096 or
                item.suffix.lower() not in types and item.name.upper() not in {"LICENSE", "NOTICE"}):
            raise ValueError("invalid pack entry")
        stamp = sha256()
        with item.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                stamp.update(chunk)
        after = item.stat()
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns, before.st_ino) != (
                after.st_size, after.st_mtime_ns, after.st_ctime_ns, after.st_ino):
            raise ValueError("pack changed during verification")
        result.append((rel.as_posix(), stamp.hexdigest()))
    result.sort(key=lambda pair: pair[0].encode("utf-8"))
    return sha256(json.dumps(result, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def load_job(args):
    root = local(args.run_dir)
    if Path(args.config) != root / "config.json" or Path(args.assets) != root / "assets.json":
        raise ValueError("job documents must belong to the requested run")
    cfg, assets = read_object(args.config), read_object(args.assets)
    inspect = args.command == "inspect"
    validate(cfg, inspect=inspect)
    if not assets or any(not isinstance(s, str) or not s for s in assets.values()):
        raise ValueError("expected nonempty model asset locations")
    pack_id = cfg["modelPackId"]
    folder = local(BASE / "model_packs" / "builtin" / pack_id)
    manifest = read_object(folder / "pack.json")
    from .model_packs.sources import registered_family
    declared = manifest.get("family")
    execution = manifest.get("execution")
    alignment = manifest.get("alignment", 16)
    entry = manifest.get("entryModule", "adapter.py")
    if (manifest.get("id") != pack_id or not isinstance(declared, str) or not _FAMILY.fullmatch(declared)
            or declared in _DENY or execution not in (None, "catalog", "declarative", "adapter")
            or (pack_id in BUILTIN_PACK_IDS and declared != pack_id)
            or entry not in ("adapter", "adapter.py") or type(alignment) is not int or not 1 <= alignment <= 1024):
        raise ValueError("pack identity mismatch")
    modality = manifest.get("modality")
    family = registered_family(declared, modality, execution, manifest.get("adapterFamily"))
    local(folder / "adapter.py", file=True)
    identity = pack_digest(folder)
    host_file = root / "_host_config.json"
    host = {}
    if host_file.exists() or pack_id not in BUILTIN_PACK_IDS:
        host = read_object(host_file)
        if host.get("mode") != "engine" or host.get("runtimePackSha256") != identity:
            raise ValueError("executable pack changed since host approval")
        if args.command == "smoke" and args.run_id != host.get("runId"):
            raise ValueError("probe identity mismatch")
    media_digests = ()
    if modality != "image":
        if (pack_id in BUILTIN_PACK_IDS or declared in BUILTIN_PACK_IDS or manifest.get("adapterFamily")
                or execution != "adapter" or manifest.get("datasetAdapter") != "media-v1"):
            raise ValueError("missing approved external media adapter")
        from .data.media_contract import check_entry
        check_entry((folder / "adapter.py").read_bytes(), family, modality)
        if not inspect:
            entries = host.get("mediaDigests")
            if (not isinstance(entries, list) or len(entries) != len(cfg["datasets"])
                    or not all(isinstance(d, str) and re.fullmatch("[a-f0-9]{64}", d) for d in entries)):
                raise ValueError("missing approved album identities")
            media_digests = tuple(entries)
    elif "datasetAdapter" in manifest or "mediaDigests" in host:
        raise ValueError("unexpected media interface for image pack")
    if not inspect:
        for item in cfg["datasets"]:
            location = local(item.get("localPath", ""))
            if not location.is_relative_to(root) or location == root:
                raise ValueError("dataset must be staged under this run")
        for option in ("resumeStatePath", "initWeightsPath"):
            value = cfg.get(option)
            if value:
                p = Path(value)
                if not local(p, file=p.is_file()).is_relative_to(root / "resume"):
                    raise ValueError("resume files must be staged for this run")
    proof = root / "provenance.json"
    decision = read_object(proof, 65536) if proof.exists() or not inspect else None
    return Job(root, cfg, assets, family, folder, identity, decision, alignment, modality, execution, media_digests)
