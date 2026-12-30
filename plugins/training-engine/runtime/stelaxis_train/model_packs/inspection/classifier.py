"""Local structural preflight. No heavyweight runtime dependencies or network IO."""
from __future__ import annotations

from pathlib import Path
from typing import Mapping

from .architecture import ANIMA, FAMILIES, KREA, MOSS, check_backbone, inspect_backbone
from .components import check_components
from .formats import Rejected
from .inventory import Catalog, collect
from .variants import CONFIG, MANUAL, RESTRICTED, SEPARATE, adapter_hint, is_quantized, variant

_INCOMPATIBLE = "block_incompatible"
_MISSING = "block_missing_components"
_BAD = "block_corrupt_or_suspicious"
_FAMILY_CONSTRAINTS = {
    MOSS: ["freeze_text_encoder", "unpadded_gdn_te_forward", "vae_fp32_bn_pack"],
    KREA: ["te_34_5_middle_padding_mrope", "rmsnorm_fp32", "cfg_cond_anchored_minus_1_offset"],
    ANIMA: ["freeze_llm_adapter", "forbid_fp8_base", "timestep_scale_0_to_1"],
}


def _result(kind: str, family: str, gate: str, reasons: list[str], *, c: Catalog | None = None,
            version: str = "n/a", tier: str = "unverified_reject", completeness: str = "n/a",
            missing: list[str] | None = None, layout: str = "unknown", layers: int = 0) -> dict:
    return {
        "schema_version": 1,
        "artifact_kind": kind,
        "family": family,
        "variant": version,
        "completeness": completeness,
        "train_gate": gate,
        "compatibility_tier": tier,
        "missing_components": missing or [],
        "structural_constraints": list(_FAMILY_CONSTRAINTS.get(family, [])),
        "reason_codes": list(dict.fromkeys(reasons)),
        "can_train": bool(c and c.strict and gate == "allow_auto" and completeness == "complete"),
        "proves_training_pass": False,
        "evidence": {
            "filename_used_for_decision": False,
            "layout_variant": layout,
            "moss_original_vae": bool(c and family == MOSS and
                                      "encoder.down.0.block.0.conv1.weight" in c.tensors("vae")),
            "moss_text_only": bool(c and family == MOSS and
                                   "model.language_model.embed_tokens.weight" in c.tensors("text_encoder")),
            "layers": layers,
            "weight_files": c.files if c else 0,
            "indexed_shards": c.shards if c else 0,
            "tensor_count": c.total_names if c else 0,
            "payload_bytes": c.total_bytes if c else 0,
        },
    }


def _classify(c: Catalog, expected: str | None, verified: str | None, origin: str | None = None) -> dict:
    kind = "full_pipeline_dir" if c.directory else "single_backbone_checkpoint"
    if c.gguf:
        family, reasons = c.gguf
        return _result("quantized_inference_archive", family, RESTRICTED, reasons,
                       c=c, version="unknown_unverified", tier=SEPARATE, layout="gguf")
    hint = adapter_hint(c)
    if hint:
        return _result("adapter_only", hint, "block_adapter_only", ["ADAPTER_ONLY_NOT_BASE_MODEL"], c=c,
                       missing=["base_model_backbone", "vae", "text_encoder"])
    weights = c.tensors("transformer")
    if weights and all(k.startswith(("encoder.", "decoder.", "quant_conv.", "post_quant_conv.", "bn.",
                                     "conv1.", "conv2.")) for k in weights):
        return _result("auxiliary_component_only", "unknown", _INCOMPATIBLE, ["AUXILIARY_COMPONENT_ONLY_VAE"], c=c)
    info = inspect_backbone(c)
    family = info.family
    if family == "unknown":
        if not c.files and not c.configs:
            raise Rejected("EMPTY_OR_NO_WEIGHT_FILES")
        return _result("unknown", family, _INCOMPATIBLE, ["UNKNOWN_ARCHITECTURE_FAIL_CLOSED"], c=c)
    if family not in FAMILIES:
        if family in {"llm_or_tts", "llm_or_vlm"}:
            kind = "non_diffusion_model"
        reason = {
            "cosmos_predict2_raw": "COSMOS_RAW_MISSING_LLM_ADAPTER_NOT_ANIMA",
            "anima_29b_40l": "ANIMA_40L_REQUIRES_29B_PROFILE_NO_28L_MIX",
            "anima_38b_dual_te": "ANIMA_38B_DUAL_TE_REQUIRES_SEPARATE_PACK",
        }.get(family, "UNSUPPORTED_ARCHITECTURE")
        return _result(kind, family, _INCOMPATIBLE, [reason], c=c,
                       tier=CONFIG if family == "anima_29b_40l" else SEPARATE, layers=info.layers)
    if expected is not None and expected != family:
        return _result(kind, family, _INCOMPATIBLE, ["MODEL_PACK_FAMILY_MISMATCH"], c=c)
    architecture = {"c": c, "layout": info.layout, "layers": info.layers}
    if is_quantized(c):
        return _result("quantized_inference_archive", family, RESTRICTED, ["PREQUANTIZED_CHECKPOINT_RESTRICTED"],
                       version="unknown_unverified", tier=SEPARATE, **architecture)
    if info.bundled:
        return _result(kind, family, MANUAL, ["AIO_BUNDLE_NEEDS_STREAMING_UNPACK"], version="unknown_unverified",
                       c=c, layout="aio_three_in_one", layers=info.layers, tier=SEPARATE)
    check_backbone(c, info)
    checks = check_components(c, info)
    if checks.mismatches:
        return _result(kind, family, _INCOMPATIBLE, checks.mismatches, missing=checks.missing,
                       completeness="component_dim_mismatch", **architecture)
    if checks.missing:
        supplied = {"text_encoder", "vae", "tokenizer"}.intersection(c.configs.keys() | c.weights.keys())
        bare = not c.directory and not supplied
        status = "backbone_only_needs_companions" if bare else "missing_required_components"
        return _result(kind, family, _MISSING, ["MISSING_" + field.upper() for field in checks.missing],
                       missing=checks.missing, completeness=status, **architecture)
    policy = variant(c, info, verified, origin)
    return _result(kind, family, policy.gate, [policy.reason, *checks.notes], version=policy.variant,
                   tier=policy.tier, completeness="complete", **architecture)


def classify_artifact(target_path: Path | str, *, asset_slots: Mapping[str, Path | str] | None = None,
                      strict_production: bool = True, expected_family: str | None = None,
                      verified_variant: str | None = None, verified_origin: str | None = None) -> dict:
    """Inspect a pipeline directory, backbone or index plus companion overrides.

    Only the host can provide verified_variant after checking provenance for this
    exact artifact. A filename, a model-supplied tag or a user-supplied pack field
    is not an attestation. Never forward these options from arbitrary model JSON.
    The non-strict mode accepts synthetic header fixtures and cannot grant training.
    Even a strict success requires the pack loader's full parameter validation.
    """
    try:
        if type(strict_production) is not bool:
            raise Rejected("INVALID_INSPECTION_MODE")
        if expected_family is not None and expected_family not in FAMILIES:
            raise Rejected("INVALID_EXPECTED_FAMILY")
        response = _classify(collect(target_path, asset_slots, strict_production), expected_family,
                             verified_variant, verified_origin)
    except Rejected as issue:
        if issue.missing:
            response = _result("incomplete_model", "unknown", _MISSING, [issue.code],
                               completeness="missing_required_components", missing=[issue.missing])
        else:
            response = _result("corrupt_or_unreadable", "unknown", _BAD, [issue.code])
    except OSError:
        response = _result("corrupt_or_unreadable", "unknown", _BAD, ["LOCAL_ARTIFACT_UNREADABLE"])
    except (ValueError, TypeError, OverflowError, RecursionError):
        response = _result("corrupt_or_unreadable", "unknown", _BAD, ["INVALID_COMPONENT_METADATA"])
    response["strict_production"] = strict_production is True
    return response
