"""Manual-confirmation inspection flow for custom external adapter model packs."""
from __future__ import annotations

import re

_VARIANT_RE = re.compile(r"[a-z0-9][a-z0-9_-]{0,79}")
_DENY_NAMES = frozenset(("__proto__", "prototype", "constructor"))


def inspect_custom_source(source, deployable, decision: dict | None = None, *, verified_files=None):
    inventory = list(source.inventory())
    weights = [item for _, item in inventory if item.name.endswith(".safetensors") and deployable(item)]
    if not weights:
        return {
            "schema_version": 1, "family": source.family, "variant": "unknown_unverified",
            "artifact_kind": "custom_pack", "completeness": "missing_required_components",
            "train_gate": "block_missing_components", "compatibility_tier": "custom_adapter",
            "missing_components": ["transformer"], "structural_constraints": [],
            "reason_codes": ["CUSTOM_ADAPTER_MISSING_WEIGHTS"],
            "can_train": False, "proves_training_pass": False,
            "evidence": {
                "filename_used_for_decision": False, "layout_variant": "custom_adapter", "layers": None,
                "weight_files": 0, "indexed_shards": 0, "tensor_count": 0, "payload_bytes": 0,
            },
        }
    key = source.fingerprint(verified_files)
    payload_bytes = sum(item.stat().st_size for item in weights)
    base_report = {
        "schema_version": 1, "family": source.family, "variant": "unknown_unverified",
        "artifact_kind": "custom_pack", "completeness": "complete",
        "train_gate": "require_manual_confirmation", "compatibility_tier": "custom_adapter",
        "missing_components": [], "structural_constraints": [],
        "reason_codes": ["CUSTOM_ADAPTER_MANUAL_CONFIRMATION"],
        "can_train": False, "proves_training_pass": False, "artifactSha256": key,
        "evidence": {
            "filename_used_for_decision": False, "layout_variant": "custom_adapter", "layers": None,
            "weight_files": len(weights), "indexed_shards": 0, "tensor_count": 0, "payload_bytes": payload_bytes,
        },
    }
    if decision is None:
        return base_report
    chosen = decision.get("variant")
    if (not isinstance(decision, dict) or type(decision.get("schemaVersion")) is not int
            or decision["schemaVersion"] != 1 or decision.get("accepted") is not True
            or decision.get("family") != source.family or decision.get("artifactSha256") != key
            or not isinstance(chosen, str) or not _VARIANT_RE.fullmatch(chosen) or chosen in _DENY_NAMES
            or not isinstance(decision.get("source"), str) or not decision["source"].strip()):
        raise ValueError("variant decision is missing or no longer matches the artifact")
    return {
        **base_report, "variant": chosen, "train_gate": "allow_with_warning",
        "can_train": True, "confirmed": True,
    }
