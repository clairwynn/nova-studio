"""Independent model-index and tensor topology checks for the three training packs."""
from __future__ import annotations

import re
from dataclasses import dataclass

from .formats import Rejected, Tensor
from .inventory import Catalog

MOSS, KREA, ANIMA = "moss_image", "krea2", "anima"
FAMILIES = {MOSS, KREA, ANIMA}
CONFLICT = "CONFLICTING_METADATA_AND_WEIGHTS"
_MODELS = {
    "MOSSImagePipeline": MOSS, "MOSSImageTransformer": MOSS, "MOSImageTransformer": MOSS,
    "Krea2Pipeline": KREA, "Krea2Transformer2DModel": KREA,
    "AnimaModularPipeline": ANIMA, "CosmosTransformer3DModel": ANIMA,
    "MossSoundEffectPipeline": "audio_dit_moss_soundeffect", "WanAudioModel": "audio_dit_moss_soundeffect",
    "FluxPipeline": "flux1", "FluxTransformer2DModel": "flux1", "Flux2Transformer2DModel": "flux2",
    "QwenImagePipeline": "qwen_image", "QwenImageTransformer2DModel": "qwen_image",
    "StableDiffusionXLPipeline": "sdxl", "UNet2DConditionModel": "sdxl",
}
_PARAMS = {
    MOSS: dict(num_layers=42, dim=3072, ffn_dim=8192, num_heads=24, latent_channels=128, text_dim=4096,
               freq_dim=256, rope_base=10000),
    KREA: dict(num_layers=28, in_channels=64, num_attention_heads=48, num_key_value_heads=12,
               attention_head_dim=128, intermediate_size=16384, text_hidden_dim=2560,
               num_layerwise_text_blocks=2, num_refiner_text_blocks=2, axes_dims_rope=[32, 48, 48]),
    ANIMA: dict(num_layers=28, in_channels=16, out_channels=16, num_attention_heads=16,
                attention_head_dim=128, concat_padding_mask=True, patch_size=[1, 2, 2]),
}
_PREFIXES = ("model.diffusion_model.", "diffusion_model.", "transformer.", "net.")


@dataclass(slots=True)
class Backbone:
    family: str
    tensors: dict[str, Tensor]
    layout: str = "unknown"
    layers: int = 0
    bundled: bool = False


def _declared(c: Catalog) -> str:
    pipe, cfg = c.config("pipeline"), c.config("transformer")
    names = [cfg.get("_class_name"), pipe.get("_class_name")]
    if "transformer" in pipe:
        item = pipe["transformer"]
        if not isinstance(item, list) or len(item) != 2 or not isinstance(item[1], str):
            raise Rejected("INVALID_TRANSFORMER_DECLARATION")
        names.append(item[1])
    claims = {_MODELS.get(k, "unsupported_architecture") for k in names if k is not None}
    mt, arch = cfg.get("model_type"), cfg.get("architectures", [])
    if mt == "moss_vl" or "MossVLForConditionalGeneration" in arch:
        claims.add("llm_or_vlm")
    elif mt in ("moss", "moss_ttsd", "moss_tts_delay", "moss2", "kimi_k2", "kimi_k25") or any(
        str(name).endswith("ForCausalLM") for name in arch
    ):
        claims.add("llm_or_tts")
    if len(claims) > 1:
        raise Rejected(CONFLICT)
    return next(iter(claims), "unknown")


def _unwrap(tensors: dict[str, Tensor]) -> dict[str, Tensor]:
    stripped = {}
    for key, tensor in tensors.items():
        for prefix in _PREFIXES:
            if key.startswith(prefix):
                key = key[len(prefix):]
                break
        if key in stripped:
            raise Rejected("DUPLICATE_NORMALIZED_KEY")
        stripped[key] = tensor
    return stripped


def _identify(c: Catalog, t: dict[str, Tensor], claim: str) -> str:
    families = set()
    if {"shared_block_modulation.weight", "shared_block_modulation._weight_qdata"} & t.keys():
        families.add(MOSS)
    if {"txtfusion.projector.weight", "text_fusion.projector.weight"} & t.keys():
        families.add(KREA)
    if {"x_embedder.proj.1.weight", "patch_embed.proj.weight"} & t.keys():
        adapter = "llm_adapter.embed.weight" in t or c.tensors("text_conditioner")
        families.add(ANIMA if adapter or claim == ANIMA else "cosmos_predict2_raw")
    if "label_emb.0.0.weight" in t or any(k.startswith(("input_blocks.0.", "down_blocks.0.")) for k in t):
        families.add("sdxl")
    if any(k.startswith(("single_transformer_blocks.0.", "single_blocks.0.")) for k in t):
        families.add("flux1")
    if any(k.startswith("transformer_blocks.59.") for k in t) and "txt_norm.weight" in t:
        families.add("qwen_image")
    if claim != "unknown":
        families.add(claim)
    if len(families) > 1:
        raise Rejected(CONFLICT)
    return next(iter(families), "unknown")


def inspect_backbone(c: Catalog) -> Backbone:
    tensors = _unwrap(c.tensors("transformer"))
    family = _identify(c, tensors, _declared(c))
    info = Backbone(family, tensors)
    if family not in FAMILIES or not tensors:
        return info
    info.bundled = any(k.startswith(("text_encoders.", "vae.", "first_stage_model.", "cond_stage_model."))
                       for k in tensors)
    if family == MOSS:
        info.layout = "fused_qkv" if "layers.0.proj.qkv.weight" in tensors else "split_qkv"
        prefix = "layers"
    elif family == KREA:
        native = "txtfusion.projector.weight" in tensors
        info.layout = "native_single_stream" if native else "diffusers_krea2"
        prefix = "blocks" if native else "transformer_blocks"
    else:
        comfy = "x_embedder.proj.1.weight" in tensors
        info.layout = "comfy_embedded_llm_adapter" if comfy else "diffusers_modular_split_conditioner"
        prefix = "blocks" if comfy else "transformer_blocks"
    pattern = re.compile(rf"^{prefix}\.(\d+)\.")
    blocks = {int(m[1]) for k in tensors if (m := pattern.match(k))}
    info.layers = len(blocks)
    if blocks != set(range(info.layers)):
        raise Rejected("NONCONTIGUOUS_TRANSFORMER_LAYERS")
    if family == ANIMA:
        if info.layers == 52 or any(k.startswith("semantic_attentions.") for k in tensors):
            info.family = "anima_38b_dual_te"
        elif info.layers == 40:
            info.family = "anima_29b_40l"
    return info


def _require(t: dict[str, Tensor], shapes: dict[str, tuple], prefix: str = "") -> None:
    for key, shape in shapes.items():
        item = t.get(prefix + key)
        if not item:
            raise Rejected("MISSING_TRANSFORMER_TENSOR", "transformer")
        if item.shape != shape or item.dtype not in ("F16", "BF16", "F32"):
            raise Rejected("TRANSFORMER_SHAPE_OR_DTYPE_MISMATCH")


def _moss(info: Backbone, strict: bool) -> None:
    t = info.tensors
    _require(t, {"video_embedder.weight": (3072, 128), "shared_block_modulation.weight": (18432, 3072),
                 "text_embedder.proj.weight": (3072, 4096), "final_linear_video.weight": (128, 3072)})
    shapes = {"proj.ffn_up_gate.weight": (16384, 3072), "proj.o.weight": (3072, 3072),
              "proj.ffn_down.weight": (3072, 8192)}
    if info.layout == "fused_qkv":
        shapes["proj.qkv.weight"] = (9216, 3072)
    else:
        shapes.update({f"proj.{letter}.weight": (3072, 3072) for letter in "qkv"})
    if strict:
        shapes.update({"norm1.weight": (3072,), "norm2.weight": (3072,),
                       "q_norm.weight": (128,), "k_norm.weight": (128,)})
    for i in range(info.layers):
        prefix = f"layers.{i}."
        if info.layout == "fused_qkv" and any(prefix + "proj." + q + ".weight" in t for q in "qkv"):
            raise Rejected("MIXED_QKV_LAYOUT")
        if info.layout == "split_qkv" and prefix + "proj.qkv.weight" in t:
            raise Rejected("MIXED_QKV_LAYOUT")
        _require(t, shapes, prefix)


def _krea(info: Backbone, strict: bool) -> None:
    native = info.layout == "native_single_stream"
    prefix, fusion = ("blocks", "txtfusion") if native else ("transformer_blocks", "text_fusion")
    inputs, outputs = ("first", "last.linear") if native else ("img_in", "final_layer.linear")
    _require(info.tensors, {fusion + ".projector.weight": (1, 12), inputs + ".weight": (6144, 64),
                            outputs + ".weight": (64, 6144)})
    norm = "prenorm.scale" if native else "norm1.weight"
    for section in ("layerwise_blocks", "refiner_blocks"):
        _require(info.tensors, {f"{fusion}.{section}.{i}.{norm}": (2560,) for i in range(2)})
    names = ("wq", "wk", "wv", "gate") if native else ("to_q", "to_k", "to_v", "to_gate")
    shapes = {f"attn.{key}.weight": (n, 6144) for key, n in zip(names, (6144, 1536, 1536, 6144))}
    if strict:
        ff = "mlp" if native else "ff"
        shapes.update({f"{ff}.gate.weight": (16384, 6144), f"{ff}.up.weight": (16384, 6144),
                       f"{ff}.down.weight": (6144, 16384)})
        shapes["attn.wo.weight" if native else "attn.to_out.0.weight"] = (6144, 6144)
    for i in range(info.layers):
        _require(info.tensors, shapes, f"{prefix}.{i}.")


def _anima(info: Backbone, strict: bool) -> None:
    if info.layout == "comfy_embedded_llm_adapter":
        prefix = "blocks"
        _require(info.tensors, {"x_embedder.proj.1.weight": (2048, 68), "final_layer.linear.weight": (64, 2048)})
        shapes = {"mlp.layer1.weight": (8192, 2048), "mlp.layer2.weight": (2048, 8192),
                  "self_attn.q_proj.weight": (2048, 2048), "cross_attn.k_proj.weight": (2048, 1024)}
        if strict:
            for key in ("k_proj", "v_proj", "output_proj"):
                shapes[f"self_attn.{key}.weight"] = (2048, 2048)
            shapes["cross_attn.v_proj.weight"] = (2048, 1024)
    else:
        prefix = "transformer_blocks"
        _require(info.tensors, {"patch_embed.proj.weight": (2048, 68), "proj_out.weight": (64, 2048)})
        shapes = {"attn1.to_q.weight": (2048, 2048), "ff.net.0.proj.weight": (8192, 2048)}
        if strict:
            for key in ("to_q", "to_k", "to_v"):
                shapes[f"attn1.{key}.weight"] = (2048, 2048)
                shapes[f"attn2.{key}.weight"] = (2048, 2048 if key == "to_q" else 1024)
    for i in range(info.layers):
        _require(info.tensors, shapes, f"{prefix}.{i}.")


def check_backbone(c: Catalog, info: Backbone) -> None:
    if not info.tensors:
        raise Rejected("MISSING_TRANSFORMER_WEIGHTS", "transformer")
    cfg, params = c.config("transformer"), _PARAMS[info.family]
    for key, expected in params.items():
        if key in cfg and (cfg[key] != expected or isinstance(cfg[key], bool) != isinstance(expected, bool)):
            raise Rejected("CONFIG_INVARIANT_MISMATCH")
    if info.layers != params["num_layers"]:
        raise Rejected("TRANSFORMER_LAYER_COUNT")
    {MOSS: _moss, KREA: _krea, ANIMA: _anima}[info.family](info, c.strict)
