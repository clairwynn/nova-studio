"""Local-only component loading. Only fixed, known model classes are instantiated."""
from __future__ import annotations

from pathlib import Path
from ..tensor_paths import native
import json
import torch
from safetensors import safe_open

from .base import Components, TrainModules
from .moss_transformer import MossBackbone
from .sources import Source, resolve_source, authorize


def _read_tensor_files(path: Path):
    if path.is_file() and not path.name.endswith(".index.json"):
        candidates = [path]
        for index in path.parent.glob("*.safetensors.index.json"):
            parts = json.loads(index.read_text("utf-8"))["weight_map"]
            if path.name in parts.values():
                candidates = [path.parent / name for name in sorted(set(parts.values()))]
                break
    elif path.is_file():
        parts = json.loads(path.read_text("utf-8"))["weight_map"]
        candidates = [path.parent / name for name in sorted(set(parts.values()))]
    else:
        candidates = sorted(item for item in path.iterdir() if item.suffix.lower() in (".safetensors", ".dat"))
    if not candidates:
        raise ValueError("no local SafeTensors weights")
    root = path if path.is_dir() else path.parent
    for file in candidates:
        if file.is_symlink() or file.parent != root or not file.is_file():
            raise ValueError("invalid weight file")
        with safe_open(native(file), framework="pt", device="cpu") as reader:
            for key in reader.keys():
                for prefix in ("model.diffusion_model.", "diffusion_model.", "net.", "transformer."):
                    if key.startswith(prefix):
                        key = key[len(prefix):]
                        raw_key = prefix + key
                        break
                else:
                    raw_key = key
                yield key, reader.get_tensor(raw_key)


def normalize_tensors(pairs, family):
    result = {}
    for key, value in pairs:
        if family == "moss_image" and key.endswith(".proj.qkv.weight"):
            if value.ndim != 2 or value.size(0) != value.size(1) * 3:
                raise ValueError("invalid MOSS fused attention layout")
            items = [(key.replace(".qkv.", "." + name + "."), tensor)
                     for name, tensor in zip("qkv", value.chunk(3, dim=0))]
        else:
            items = [(key, value)]
        for target, tensor in items:
            if target in result:
                raise ValueError("duplicate normalized tensor")
            result[target] = tensor
    return result


def _strict_load(module, tensors, dtype, device):
    expected = module.state_dict()
    if set(expected) != set(tensors):
        missing = len(set(expected) - set(tensors))
        extra = len(set(tensors) - set(expected))
        raise ValueError(f"incomplete checkpoint: missing={missing}, unexpected={extra}")
    for name, param in expected.items():
        value = tensors[name]
        if param.shape != value.shape or param.is_floating_point() != value.is_floating_point():
            raise ValueError("parameter layout differs from selected model")
    # Convert on the destination device one tensor at a time. No random full-size copy.
    for key in tensors:
        item = tensors[key]
        target = dtype if item.is_floating_point() else item.dtype
        if key.endswith((".norm_q.weight", ".norm_k.weight", ".q_norm.weight", ".k_norm.weight", "rope.bands")):
            target = torch.float32
        tensors[key] = item.to(dtype=target, device=device)
    module.load_state_dict(tensors, strict=True, assign=True)
    if any(p.is_meta for p in module.parameters()):
        raise ValueError("unbound model parameter")
    return module.requires_grad_(False).eval()


def _local(cls, folder: Path, *, dtype, device, transformers=False):
    if not folder.is_dir() or not (folder / "config.json").is_file():
        raise ValueError("this component requires an exported local directory with config.json")
    params = dict(local_files_only=True, use_safetensors=True, output_loading_info=True)
    if transformers:
        params.update(trust_remote_code=False, dtype=dtype)
    else:
        params["torch_dtype"] = dtype
    model, report = cls.from_pretrained(str(folder), **params)
    if not isinstance(report, dict) or any(report.get(x) for x in (
            "missing_keys", "unexpected_keys", "mismatched_keys", "error_msgs", "conversion_errors")):
        raise ValueError(f"{cls.__name__} does not match its checkpoint")
    if any(t.is_meta for t in model.parameters()):
        raise ValueError("unbound component parameters")
    return model.eval().requires_grad_(False).to(device)


def _backbone(source: Source, layout, library, dtype, device):
    family = source.family
    path = source.location("transformer")
    if family == "moss_image":
        with torch.device("meta"):
            net = MossBackbone()
        state = normalize_tensors(_read_tensor_files(path), family)
        state.setdefault("rope.bands", net.rope.make_bands("cpu"))
        return _strict_load(net, state, dtype, device), None
    if family == "krea2":
        if layout == "native_single_stream":
            from diffusers.loaders.single_file_utils import convert_krea2_transformer_checkpoint_to_diffusers
            native = normalize_tensors(_read_tensor_files(path), family)
            converted = convert_krea2_transformer_checkpoint_to_diffusers(native)
            with torch.device("meta"):
                net = library.Krea2Transformer2DModel()
            return _strict_load(net, converted, dtype, device), None
        cls = library.Krea2Transformer2DModel
        if not path.is_dir() or not (path / "config.json").is_file():
            with torch.device("meta"):
                net = cls()
            return _strict_load(net, normalize_tensors(_read_tensor_files(path), family), dtype, device), None
        return _local(cls, path, dtype=dtype, device=device), None
    if layout == "comfy_embedded_llm_adapter":
        from diffusers.loaders.single_file_utils import convert_cosmos_transformer_checkpoint_to_diffusers
        raw = normalize_tensors(_read_tensor_files(path), family)
        hidden = {k[12:]: raw.pop(k) for k in list(raw) if k.startswith("llm_adapter.")}
        converted = convert_cosmos_transformer_checkpoint_to_diffusers(raw)
        with torch.device("meta"):
            net = library.CosmosTransformer3DModel(
                in_channels=16, out_channels=16, num_attention_heads=16, num_layers=28,
                attention_head_dim=128, patch_size=(1, 2, 2), max_size=(128, 240, 240),
                encoder_hidden_states_channels=1024, text_embed_dim=1024, mlp_ratio=4,
                adaln_lora_dim=256, concat_padding_mask=True, rope_scale=(1, 4, 4),
                crossattn_proj_in_channels=1024, use_crossattn_projection=False)
            adapter = library.AnimaTextConditioner()
        return _strict_load(net, converted, dtype, device), _strict_load(adapter, hidden, dtype, device)
    net = _local(library.CosmosTransformer3DModel, path, dtype=dtype, device=device)
    adapter = _local(library.AnimaTextConditioner, source.location("text_conditioner"), dtype=dtype, device=device)
    return net, adapter


def verify_options(family, cfg):
    runtime = cfg.get("runtime", {})
    options = cfg.get("packOptions", {})
    train = cfg.get("network", {})
    if set(options) - {"maxTextLength", "vaeLatentMode"}:
        raise ValueError("unknown model pack option")
    maximum = options.get("maxTextLength", 512)
    if type(maximum) is not int or not 8 <= maximum <= (4096 if family == "moss_image" else 512):
        raise ValueError("invalid text length")
    if options.get("vaeLatentMode", "mode") not in ("mode", "sample"):
        raise ValueError("unsupported posterior mode")
    if train.get("trainTextEncoder2"):
        raise ValueError("this pack has no second trainable text encoder")
    if family == "moss_image" and (train.get("trainTextEncoder") or runtime.get("mixedPrecision") == "fp16"):
        raise ValueError("MOSS requires frozen text features and BF16 or FP32 computation")
    mode = runtime.get("quantizeMode", "none")
    if mode not in ("none", "qfloat8", "fp8", "int8", "nf4"):
        raise ValueError("no registered quantization implementation")
    if runtime.get("quantizeTextEncoder") and mode == "none":
        raise ValueError("text quantization requires a quantized storage type")
    if train.get("type") == "full" and (mode != "none" or any(runtime.get(x) for x in
            ("blocksToSwap", "layerOffload", "cpuOffload"))):
        raise ValueError("full training requires uncompressed trainable layers on their compute device")
    if runtime.get("attentionBackend", "sdpa") not in ("sdpa","math","flash","xformers","sage"):
        raise ValueError("this model does not provide the requested attention processor")


def load_components(pack, asset_paths, cfg, decision, device):
    verify_options(pack.pack_id, cfg)
    if torch.device(device).type == "cpu" and cfg.get("runtime", {}).get("attentionBackend","sdpa") not in ("sdpa","math"):
        raise ValueError("the requested attention backend requires a GPU")
    source = resolve_source(pack.pack_id, asset_paths)
    report = authorize(source, decision)
    import transformers
    import diffusers
    runtime = cfg.get("runtime", {})
    dtype = {"bf16": torch.bfloat16, "fp32": torch.float32, "fp16": torch.float16}[runtime.get("mixedPrecision", "fp32")]
    if torch.device(device).type == "cpu" and dtype == torch.float16:
        raise ValueError("unsupported CPU precision")
    from ..memory import stage_linear_layers
    buffered = runtime.get("quantizeMode","none") != "none" or any(runtime.get(k) for k in
        ("blocksToSwap","cpuOffload","layerOffload"))
    load_device = "cpu" if buffered else device
    net, conditioner = _backbone(source, report["evidence"]["layout_variant"], diffusers, dtype, load_device)
    net = stage_linear_layers(net, runtime, device)
    if conditioner is not None:
        conditioner.to(device)
    if runtime.get("gradientCheckpointing", True):
        net.enable_gradient_checkpointing()
    encoder_name = {"moss_image": "Qwen3_5Model", "krea2": "Qwen3VLModel", "anima": "Qwen3Model"}[pack.pack_id]
    evidence = report["evidence"]
    text_path = source.location("text_encoder")
    if pack.pack_id == "moss_image" and evidence.get("moss_text_only"):
        from .moss_components import load_text
        folder = text_path if text_path.is_dir() else text_path.parent
        text = load_text(text_path, folder / "config.json", load_device, dtype)
    else:
        text = _local(getattr(transformers, encoder_name), text_path,
                      dtype=dtype, device=load_device, transformers=True)
    text = stage_linear_layers(text, runtime, device, text=True)
    def tokenizer(slot):
        return transformers.AutoTokenizer.from_pretrained(str(source.location(slot)), local_files_only=True,
                                                          trust_remote_code=False, padding_side="right")
    vae_type = diffusers.AutoencoderKLFlux2 if pack.pack_id == "moss_image" else diffusers.AutoencoderKLQwenImage
    if pack.pack_id == "moss_image" and evidence.get("moss_original_vae"):
        from .moss_components import load_vae
        vae = load_vae(source.location("vae"), device)
    else:
        vae = _local(vae_type, source.location("vae"), dtype=torch.float32, device=device)
    if runtime.get("vaeTiling"):
        vae.enable_tiling()
    if runtime.get("vaeSlicing"):
        vae.enable_slicing()
    te_active = bool(cfg.get("network", {}).get("trainTextEncoder"))
    if te_active and runtime.get("gradientCheckpointing", True):
        text.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
    return Components(TrainModules(net, text, te_active), tokenizer("tokenizer"), vae, cfg.get("packOptions", {}),
                      conditioner, tokenizer("t5_tokenizer") if conditioner is not None else None,
                      report["artifactSha256"], compute_device=torch.device(device), compute_dtype=dtype)
