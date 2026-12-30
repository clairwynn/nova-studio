"""Bind original MOSS, Qwen3.5 and FLUX.2 SafeTensors without a converted weight copy."""
from __future__ import annotations

import json
import re
from pathlib import Path

import torch

from .loading import _read_tensor_files, _strict_load, normalize_tensors
from .moss_transformer import MossBackbone


def vae_weights(pairs):
    """Map the original FLUX.2 autoencoder layout to AutoencoderKLFlux2."""
    output = {}
    attention = {"norm": "group_norm", "q": "to_q", "k": "to_k", "v": "to_v", "proj_out": "to_out.0"}
    for original, value in pairs:
        key = re.sub(r"^encoder\.quant_conv\.", "quant_conv.", original)
        key = re.sub(r"^decoder\.post_quant_conv\.", "post_quant_conv.", key)
        key = re.sub(r"^encoder\.down\.(\d+)\.", r"encoder.down_blocks.\1.", key)
        key = re.sub(r"^decoder\.up\.(\d+)\.", lambda m: f"decoder.up_blocks.{3-int(m[1])}.", key)
        key = key.replace(".block.", ".resnets.").replace(".nin_shortcut.", ".conv_shortcut.")
        key = key.replace(".upsample.conv.", ".upsamplers.0.conv.").replace(".downsample.conv.", ".downsamplers.0.conv.")
        key = key.replace(".norm_out.", ".conv_norm_out.")
        key = re.sub(r"\.mid\.block_([12])\.", lambda m: f".mid_block.resnets.{int(m[1])-1}.", key)
        attn = re.fullmatch(r"(encoder|decoder)\.mid\.attn_1\.(\w+)\.(weight|bias)", key)
        if attn:
            key = f"{attn[1]}.mid_block.attentions.0.{attention[attn[2]]}.{attn[3]}"
            if value.ndim == 4 and value.shape[-2:] == (1, 1):
                value = value[:, :, 0, 0]
        if key in output:
            raise ValueError("duplicate FLUX.2 tensor")
        output[key] = value
    return output


def load_vae(file: Path, device):
    from diffusers import AutoencoderKLFlux2
    state = vae_weights(_read_tensor_files(file))
    decoder = int(state["decoder.conv_in.weight"].size(0))
    widths = {512: (128, 256, 512, 512), 384: (96, 192, 384, 384)}
    if decoder not in widths:
        raise ValueError("unknown FLUX.2 decoder shape")
    with torch.device("meta"):
        vae = AutoencoderKLFlux2(decoder_block_out_channels=widths[decoder])
    return _strict_load(vae, state, torch.float32, device)


def load_text(file: Path, config_path: Path, device, dtype=torch.bfloat16):
    import transformers
    from accelerate import init_empty_weights
    raw = json.loads(config_path.read_text("utf-8"))
    if raw.get("model_type") != "qwen3_5" or raw["text_config"]["hidden_size"] != 4096:
        raise ValueError("MOSS requires Qwen3.5-9B text configuration")
    config = transformers.Qwen3_5TextConfig(**raw["text_config"])
    config._attn_implementation = "sdpa"
    # Rotary frequency buffers are computed at construction and not present in the checkpoint.
    with init_empty_weights(include_buffers=False):
        module = transformers.Qwen3_5TextModel(config)
    prefix = "model.language_model."
    params = {}
    for key, value in _read_tensor_files(file):
        if key.startswith(prefix):
            name = key[len(prefix):]
            if name in params:
                raise ValueError("duplicate Qwen3.5 tensor")
            params[name] = value
    return _strict_load(module, params, dtype, device).to(device=device)


def load_transformer(file: Path, device, dtype=torch.bfloat16):
    with torch.device("meta"):
        net = MossBackbone()
    state = normalize_tensors(_read_tensor_files(file), "moss_image")
    state.setdefault("rope.bands", net.rope.make_bands("cpu"))
    return _strict_load(net, state, dtype, device)
