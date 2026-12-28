"""Classify model roles and resolve variant claims. Filenames never enter this module."""
from __future__ import annotations

import math
import re
from dataclasses import dataclass

from .architecture import ANIMA, KREA, MOSS, Backbone
from .formats import Rejected
from .inventory import Catalog

_ADAPTER = re.compile(
    r"(?:^|\.)(?:lora_(?:[AB]|down|up|mid|embedding_[AB]|linear_layer)|hada_w[12]_[ab]|"
    r"lokr_w[12](?:_[ab])?|oft_(?:blocks|diag)|dora_scale|diff_b|diff|alpha)(?:\.|$)"
    r"|(?:^|\.)(?:lora_unet_|lora_te\d?_|lllite_|moss_lllite|lllite_unet|lllite_blocks)"
)
# Native Krea RMSNorm parameters end in ".scale" and are floating point.
_QUANT = re.compile(
    r"(?:^|\.)(?:weight_scale(?:_2)?|_weight_scale|scale_weight|input_scale|comfy_quant|"
    r"_weight_qdata|entropack_quant_state|packed_weight_indices|weight_codebook|weight_s_channel|"
    r"weight_s_rel|scaled_fp8|absmax|quant_map|nested_absmax|nested_quant_map|quant_state|qweight|"
    r"qzeros|g_idx|wscales|wtscale|smooth_factor|encoded_exponent|sign_mantissa|output_positions|"
    r"gaps|luts|_data|_scale|scales)(?:\.|$)"
)
_FLOAT = {"BF16", "F16", "F32"}
_VARIANTS = {MOSS: {"base", "sft", "fp16_healed"}, KREA: {"raw"}, ANIMA: {"base", "aesthetic", "preview"}}
_ALIASES = {"dmd": "turbo", "distilled": "turbo", "fp16_fixed": "fp16_healed"}
_ORIGINS = {"merge": "merge", "merged": "merge", "custom-merge": "merge", "finetune": "finetune",
            "fine-tune": "finetune", "fine_tune": "finetune", "finetuned": "finetune", "fine-tuned": "finetune"}
RESTRICTED = "block_distilled_or_quantized"
MANUAL = "require_manual_confirmation"
CONFIG = "config_only_override"
SEPARATE = "separate_implementation_required"


@dataclass(frozen=True, slots=True)
class Variant:
    variant: str
    gate: str
    reason: str
    tier: str = CONFIG


def adapter_hint(c: Catalog) -> str | None:
    keys = c.tensors("transformer")
    count = sum(bool(_ADAPTER.search(k)) for k in keys)
    if "adapter" not in c.configs and not count:
        return None
    if keys and count / len(keys) < 0.6 and len(keys) - count > 8:
        raise Rejected("MIXED_ADAPTER_AND_BASE_WEIGHTS")
    if any(("layers." in k and ".proj." in k) or "moss_lllite" in k for k in keys):
        return MOSS
    if any("llm_adapter" in k or "lora_unet_blocks_" in k or
           (".self_attn.q_proj." in k and 2048 in t.shape) for k, t in keys.items()):
        return ANIMA
    if any(("txtfusion" in k or "text_fusion" in k or ".attn." in k) and
           (6144 in t.shape or 2560 in t.shape) for k, t in keys.items()):
        return KREA
    return "unknown"


def is_quantized(c: Catalog) -> bool:
    if c.quantized:
        return True
    for cfg in c.configs.values():
        for section in (cfg, cfg.get("text_config", {})):
            if isinstance(section, dict) and any(section.get(key) for key in (
                "quantization_config", "quant_method", "quantization", "load_in_4bit", "load_in_8bit"
            )):
                return True
    return any(_QUANT.search(k) or v.dtype.startswith("F8") or (v.dtype not in _FLOAT and
               (len(v.shape) > 1 or k.endswith(".weight")))
               for ts in c.weights.values() for k, v in ts.items())


def _flag(value: object) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str) and value.lower().strip() in ("true", "false"):
        return value.lower().strip() == "true"
    raise Rejected("INVALID_DISTILLATION_FLAG")


def _positive(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, (float, int, str)):
        raise Rejected("INVALID_VARIANT_PARAMETER")
    try:
        parsed = float(value)
    except (ValueError, OverflowError) as exc:
        raise Rejected("INVALID_VARIANT_PARAMETER") from exc
    if not math.isfinite(parsed) or parsed < 0:
        raise Rejected("INVALID_VARIANT_PARAMETER")
    return parsed


def _name(raw: str) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise Rejected("INVALID_VARIANT_LABEL")
    value = raw.strip().lower()
    return _ALIASES.get(value, value)


def _claims(c: Catalog, verified: str | None) -> tuple[set[str], set[bool], bool]:
    labels, distilled, fast = set(), set(), False
    for meta in (c.config("pipeline"), c.config("transformer"), *c.metadata):
        for field in ("variant", "model_variant", "stelaxis_variant"):
            if field in meta:
                labels.add(_name(meta[field]))
        if "is_distilled" in meta:
            distilled.add(_flag(meta["is_distilled"]))
        if "recommended_steps" in meta:
            steps = _positive(meta["recommended_steps"])
            cfg = meta.get("recommended_cfg", meta.get("recommended_guidance_scale"))
            if cfg is not None and _positive(cfg) <= 1.0 and steps <= 12:
                fast = True
    if verified is not None:
        labels.add(_name(verified))
    return labels, distilled, fast


def _accepted(family: str, name: str) -> Variant:
    if name == "sft":
        return Variant(name, "allow_with_warning", "VARIANT_SFT_FINETUNE_CAUTION")
    if name == "aesthetic":
        return Variant(name, "allow_with_warning", "VARIANT_AESTHETIC_STYLE_BIAS_CAUTION")
    if name == "fp16_healed":
        return Variant(name, "allow_with_warning", "VARIANT_FP16_HEALED_CAUTION")
    if name == "preview":
        return Variant(name, "allow_with_warning", "VARIANT_PREVIEW_CAUTION")
    reason = "VARIANT_RAW_TRAINABLE" if name == "raw" else f"VARIANT_BASE_TRAINABLE:{family}"
    return Variant(name, "allow_auto", reason, "shared_adapter")


def variant(c: Catalog, info: Backbone, verified: str | None, origin: str | None = None) -> Variant:
    family = info.family
    claims, distilled, fast = _claims(c, verified)
    if family == MOSS and ({"step_codes", "latent_mix.Q"} & info.tensors.keys()):
        return Variant("turbo", RESTRICTED, "DISTILLED_DMD_OR_TURBO_BLOCKED", SEPARATE)
    # A relation describes parentage, never a replacement for a verified base version.
    relations = {_ORIGINS[label] for label in claims if label in _ORIGINS}
    claims.difference_update(_ORIGINS)
    if len(relations) > 1 or (relations and verified is not None and origin not in relations):
        raise Rejected("CONFLICTING_VARIANT_CLAIMS")
    if len(claims) > 1 or len(distilled) > 1:
        raise Rejected("CONFLICTING_VARIANT_CLAIMS")
    name = next(iter(claims), "")
    if ((name and name != "turbo" and True in distilled) or (name == "turbo" and False in distilled)
            or (fast and (False in distilled or name and name != "turbo"))):
        raise Rejected("CONFLICTING_VARIANT_CLAIMS")
    if name == "turbo" or True in distilled or fast:
        return Variant("turbo", RESTRICTED, "DISTILLED_TURBO_INFERENCE_ONLY")
    if family == MOSS and all(t.dtype == "F32" for t in info.tensors.values()):
        return Variant("unknown_unverified", MANUAL, "SUSPECTED_DMD_ALL_F32_REQUIRE_CONFIRMATION")
    if family == MOSS and any(t.dtype == "F16" for t in info.tensors.values()) and name != "fp16_healed":
        return Variant("unknown_unverified", MANUAL, "MOSS_FP16_REQUIRES_PROVENANCE")
    if relations and verified is None:
        return Variant("unknown_unverified", MANUAL, "UNVERIFIED_DERIVATIVE")
    if family == KREA and not name and False in distilled:
        name = "raw"
    if not name:
        reason = {MOSS: "VARIANT_UNVERIFIED_MOSS_BASE_VS_SFT_IDENTICAL_CONFIG",
                  KREA: "VARIANT_UNVERIFIED_CANNOT_DISTINGUISH_RAW_VS_TURBO",
                  ANIMA: "VARIANT_UNVERIFIED_CANNOT_DISTINGUISH_BASE_AESTHETIC_TURBO"}[family]
        return Variant("unknown_unverified", MANUAL, reason)
    if name not in _VARIANTS[family]:
        return Variant("unknown_unverified", MANUAL, "UNVERIFIED_DERIVATIVE")
    # Same shapes cannot prove provenance. Only the host can attest an artifact.
    if c.strict and verified is None:
        return Variant(name, MANUAL, "VARIANT_PROVENANCE_REQUIRED")
    return _accepted(family, name)
