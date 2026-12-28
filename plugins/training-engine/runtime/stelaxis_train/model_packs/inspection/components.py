"""Validate companion model shapes and metadata independently of backbone labels."""
from __future__ import annotations

import re
from dataclasses import dataclass, field

from .architecture import ANIMA, KREA, MOSS, Backbone
from .formats import Tensor
from .inventory import Catalog

_ENCODERS = {
    MOSS: ("qwen3_5", "Qwen3_5", 4096, 32, 248320),
    KREA: ("qwen3_vl", "Qwen3VL", 2560, 36, 151936),
    ANIMA: ("qwen3", "Qwen3", 1024, 28, 151936),
}


@dataclass(slots=True)
class Checks:
    missing: list[str] = field(default_factory=list)
    mismatches: list[str] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)

    def check(self, condition: bool, code: str) -> None:
        if not condition and code not in self.mismatches:
            self.mismatches.append(code)

    def declaration(self, pipe: dict, slot: str, allowed: set[str]) -> None:
        if slot in pipe:
            entry = pipe[slot]
            valid = isinstance(entry, list) and len(entry) == 2 and entry[1] in allowed
            self.check(valid, "PIPELINE_DECLARATION_MISMATCH_" + slot.upper())


def _shaped(weights: dict[str, Tensor], key: str, shape: tuple) -> bool:
    tensor = weights.get(key)
    return bool(tensor and tensor.shape == shape and tensor.dtype in ("F16", "BF16", "F32"))


def _vae(c: Catalog, family: str, out: Checks) -> None:
    vae, cfg = c.tensors("vae"), c.config("vae")
    if not vae:
        out.missing.append("vae")
        return
    moss = family == MOSS
    kl = "AutoencoderKLFlux2" if moss else "AutoencoderKLQwenImage"
    out.declaration(c.config("pipeline"), "vae", {kl})
    out.check(cfg.get("_class_name", kl) == kl, "VAE_CLASS_MISMATCH")
    channels = 32 if moss else 16
    out.check(all(cfg.get(k, channels) == channels for k in ("latent_channels", "z_dim")), "VAE_CHANNEL_MISMATCH")
    if moss:
        out.check(not any("mossfet_extra_resnets" in k for k in vae), "REJECT_VAE_MOSSFET_MODIFIED")
        out.check(all(_shaped(vae, "bn.running_" + k, (128,)) for k in ("mean", "var")), "VAE_BN_MISMATCH")
        dec = vae.get("decoder.conv_in.weight")
        out.check(bool(dec and dec.shape[1:] == (32, 3, 3)), "VAE_DECODER_SHAPE_MISMATCH")
        if c.strict:
            out.check(_shaped(vae, "encoder.conv_out.bias", (64,)), "VAE_ENCODER_SHAPE_MISMATCH")
        return
    comfy = "encoder.conv1.weight" in vae
    conv = "conv1" if comfy else "conv_in"
    enc = vae.get(f"encoder.{conv}.weight")
    dec = vae.get(f"decoder.{conv}.weight")
    if (enc and len(enc.shape) == 4) or (dec and len(dec.shape) == 4):
        out.check(False, "REJECT_VAE_FLUX_2D_16CH")
        return
    out.check("decoder.upsamples.0.upsamples.0.residual.2.weight" not in vae, "REJECT_VAE_WAN22_OR_QWEN21_MISMATCH")
    out.check(_shaped(vae, f"encoder.{conv}.weight", (96, 3, 3, 3, 3)), "VAE_ENCODER_SHAPE_MISMATCH")
    out.check(_shaped(vae, f"decoder.{conv}.weight", (384, 16, 3, 3, 3)), "VAE_DECODER_SHAPE_MISMATCH")
    post = "conv2.weight" if comfy else "post_quant_conv.weight"
    out.check(_shaped(vae, post, (16, 16, 1, 1, 1)), "VAE_POST_QUANT_SHAPE_MISMATCH")


def _encoder(c: Catalog, family: str, out: Checks) -> None:
    tensors, cfg, pipe = c.tensors("text_encoder"), c.config("text_encoder"), c.config("pipeline")
    if not tensors:
        out.missing.append("text_encoder")
        return
    tag, cls, width, layers, vocab = _ENCODERS[family]
    allowed = {cls + s for s in ("Model", "TextModel", "ForConditionalGeneration", "ForCausalLM")}
    out.declaration(pipe, "text_encoder", allowed | ({"Qwen2Model"} if family == KREA else set()))
    if family == KREA:
        if pipe.get("text_encoder") == ["transformers", "Qwen2Model"]:
            out.notes.append("TE_CLASS_DRIFT_TOLERATED_BY_DIM")
        selection = list(range(2, 36, 3))
        out.check(pipe.get("text_encoder_select_layers", selection) == selection, "KREA_TEXT_LAYER_MISMATCH")
    if "architectures" in cfg:
        arch = cfg["architectures"]
        valid = isinstance(arch, list) and bool(arch) and all(v in allowed for v in arch)
        out.check(valid, "TEXT_ENCODER_CLASS_MISMATCH")
    sub = cfg.get("text_config", cfg)
    if not isinstance(sub, dict):
        out.check(False, "INVALID_TEXT_CONFIG")
        return
    for obj in (cfg, sub):
        out.check(obj.get("model_type", tag) in (tag, tag + "_text"), "TEXT_ENCODER_CLASS_MISMATCH")
        for field_name, expected in (("hidden_size", width), ("num_hidden_layers", layers), ("vocab_size", vocab)):
            value = obj.get(field_name, expected)
            out.check(type(value) is int and value == expected, "TEXT_ENCODER_DIMENSION_MISMATCH")
    embeddings = [key for key in tensors if key == "embed_tokens.weight" or key.endswith(".embed_tokens.weight")]
    out.check(len(embeddings) == 1 and _shaped(tensors, embeddings[0], (vocab, width)), "TEXT_EMBEDDING_MISMATCH")
    if not embeddings:
        return
    prefix = embeddings[0].removesuffix("embed_tokens.weight")
    if family == MOSS:
        out.check(sub.get("full_attention_interval", 4) == 4, "MOSS_ATTENTION_INTERVAL_MISMATCH")
        out.check(_shaped(tensors, prefix + "layers.0.linear_attn.A_log", (32,)), "MOSS_GDN_MISMATCH")
    if family == ANIMA:
        for qk in ("q", "k"):
            key = prefix + f"layers.0.self_attn.{qk}_norm.weight"
            out.check(_shaped(tensors, key, (128,)), "ANIMA_QK_NORM_MISSING")
    if c.strict:
        layer = re.compile(re.escape(prefix) + r"layers\.(\d+)\.")
        seen = {int(m[1]) for key in tensors if (m := layer.match(key))}
        out.check(seen == set(range(layers)), "INCOMPLETE_TEXT_ENCODER")
        for i in range(layers):
            if family == MOSS and (i + 1) % 4:
                required = ("linear_attn.A_log",)
            else:
                required = ("self_attn.q_proj.weight", "self_attn.k_proj.weight", "self_attn.v_proj.weight")
            out.check(all(prefix + f"layers.{i}." + key in tensors for key in required), "INCOMPLETE_TEXT_ENCODER")


def _conditioner(c: Catalog, info: Backbone, out: Checks) -> None:
    if info.family != ANIMA:
        out.check(not c.tensors("text_conditioner"), "UNEXPECTED_TEXT_CONDITIONER")
        return
    own = {k[12:]: v for k, v in info.tensors.items() if k.startswith("llm_adapter.")}
    external = c.tensors("text_conditioner")
    out.check(not (external and own), "AMBIGUOUS_TEXT_CONDITIONER")
    tensors = external or own
    if not tensors:
        out.missing.append("llm_adapter")
        return
    out.declaration(c.config("pipeline"), "text_conditioner", {"AnimaTextConditioner"})
    cfg = c.config("text_conditioner")
    params = {"_class_name": "AnimaTextConditioner", "source_dim": 1024, "target_dim": 1024,
              "model_dim": 1024, "num_layers": 6, "target_vocab_size": 32128}
    out.check(all(cfg.get(k, v) == v for k, v in params.items()), "LLM_ADAPTER_CONFIG_MISMATCH")
    out.check(_shaped(tensors, "embed.weight", (32128, 1024)), "LLM_ADAPTER_EMBED_MISMATCH")
    out.check(_shaped(tensors, "out_proj.weight", (1024, 1024)), "LLM_ADAPTER_OUTPUT_MISMATCH")
    for i in range(6):
        out.check(_shaped(tensors, f"blocks.{i}.cross_attn.q_proj.weight", (1024, 1024)), "LLM_ADAPTER_LAYER_MISMATCH")


def _tokenizer(c: Catalog, family: str, out: Checks) -> None:
    for role in (("tokenizer", "t5_tokenizer") if family == ANIMA else ("tokenizer",)):
        names = {"Qwen2Tokenizer", "Qwen2TokenizerFast"} if role == "tokenizer" else {"T5Tokenizer", "T5TokenizerFast"}
        out.declaration(c.config("pipeline"), role, names)
        cfg = c.config(role)
        if not cfg or (c.strict and role not in c.token_data):
            out.missing.append(role)
            continue
        out.check(cfg.get("tokenizer_class") in names, "TOKENIZER_CLASS_MISMATCH")
        if family == MOSS:
            template = cfg.get("chat_template")
            if not c.chat and not (isinstance(template, str) and template.strip()):
                out.missing.append("tokenizer_chat_template")


def _scheduler(c: Catalog, family: str, out: Checks) -> None:
    pipe, cfg = c.config("pipeline"), c.config("scheduler")
    expected = "MOSSImageScheduler" if family == MOSS else "FlowMatchEulerDiscreteScheduler"
    out.declaration(pipe, "scheduler", {expected})
    if not cfg:
        # A single backbone needs an explicit schedule from its pack in production.
        if c.directory or c.strict:
            out.missing.append("scheduler")
        else:
            out.notes.append("SCHEDULER_REQUIRED_FROM_PACK")
        return
    out.check(cfg.get("_class_name") == expected, "SCHEDULER_CLASS_MISMATCH")
    out.check(cfg.get("num_train_timesteps") == 1000, "SCHEDULER_TIMESTEP_MISMATCH")
    for meta in (pipe, c.config("transformer"), cfg, *c.metadata):
        if "prediction_type" in meta:
            valid = meta["prediction_type"] in ("flow_prediction", "flow", "flow_matching")
            out.check(valid, "PREDICTION_TYPE_MISMATCH")
    if family == MOSS:
        out.check(cfg.get("training_shift", 1) == 1 and cfg.get("invert_sigmas", False) is False,
                  "MOSS_TRAINING_SCHEDULE_MISMATCH")


def check_components(c: Catalog, info: Backbone) -> Checks:
    out = Checks()
    _conditioner(c, info, out)
    _vae(c, info.family, out)
    _encoder(c, info.family, out)
    _tokenizer(c, info.family, out)
    _scheduler(c, info.family, out)
    return out
