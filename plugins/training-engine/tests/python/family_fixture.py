"""CPU architecture fixtures only. Small dimensions are never accepted by the production inspector."""
import json
from pathlib import Path
import torch
from PIL import Image
from safetensors.torch import save_file

from stelaxis_train.model_packs.conditioning import _PREFIX, _SUFFIX
from stelaxis_train.model_packs.moss_transformer import MossBackbone
from stelaxis_train.model_packs.sources import resolve_source

MOSS = dict(dim=32, ffn_dim=64, freq_dim=16, num_heads=2, num_layers=2, text_dim=32)


def tokenizer(path):
    from tokenizers import Tokenizer, models, normalizers, pre_tokenizers
    from transformers import PreTrainedTokenizerFast
    vocab = {"[PAD]": 0, "[UNK]": 1, "fox": 2, "red": 3, "soft": 4, "tree": 5, "night": 6}
    core = Tokenizer(models.WordLevel(vocab=vocab, unk_token="[UNK]"))
    # Only the tokenizer vocabulary/template is synthetic. Retain all 34 prefix and 5 suffix positions.
    core.normalizer = normalizers.Sequence([
        normalizers.Replace(_PREFIX, "tag " * 34), normalizers.Replace(_SUFFIX, "end " * 5)])
    core.pre_tokenizer = pre_tokenizers.WhitespaceSplit()
    tok = PreTrainedTokenizerFast(tokenizer_object=core, unk_token="[UNK]", pad_token="[PAD]")
    tok.chat_template = """{% for message in messages %}user {{ message['content'] }} end{% endfor %}"""
    tok.save_pretrained(path)


def qwen(family):
    import transformers as t
    text = dict(vocab_size=64, hidden_size=32, num_hidden_layers=2, intermediate_size=64, head_dim=16,
                num_attention_heads=2, num_key_value_heads=2, max_position_embeddings=256, use_cache=False)
    vision = dict(depth=1, hidden_size=32, intermediate_size=64, num_heads=2,
                  out_hidden_size=32, num_position_embeddings=16, spatial_merge_size=1, patch_size=4)
    if family == "anima":
        return t.Qwen3Model(t.Qwen3Config(**text))
    if family == "krea2":
        vision.update(deepstack_visual_indexes=[])
        text.update(num_hidden_layers=36, rope_parameters={"rope_type":"default","rope_theta":10000.,"mrope_section":[2,3,3]})
        return t.Qwen3VLModel(t.Qwen3VLConfig(text_config=text, vision_config=vision))
    text.update(linear_key_head_dim=16, linear_value_head_dim=16, linear_num_key_heads=2, linear_num_value_heads=2,
                layer_types=["linear_attention", "full_attention"],
                rope_parameters={"rope_type":"default","rope_theta":10000., "mrope_section":[2,3,3], "partial_rotary_factor":1.0})
    return t.Qwen3_5Model(t.Qwen3_5Config(text_config=text, vision_config=vision))


def build_repo(root: Path, family: str):
    import diffusers as d
    repo = root / "repo"
    torch.manual_seed(100)
    tokenizer(repo / "tokenizer")
    encoder = qwen(family)
    encoder.save_pretrained(repo / "text_encoder")
    if family == "moss_image":
        vae = d.AutoencoderKLFlux2(block_out_channels=(16,16,16,16), norm_num_groups=4, layers_per_block=1)
        weights = MossBackbone(**MOSS).state_dict()
        folder = repo / "transformer"
        folder.mkdir(exist_ok=True)
        index = {}
        for i in range(2):
            shard = f"model-0000{i+1}-of-00002.safetensors"
            chunk = {key: weights[key] for key in list(weights)[i::2]}
            save_file(chunk, folder / shard)
            index.update(dict.fromkeys(chunk, shard))
        (folder / "model.safetensors.index.json").write_text(json.dumps({"weight_map": index}), encoding="utf8")
    else:
        vae = d.AutoencoderKLQwenImage(base_dim=8, dim_mult=[1,2,2,2], num_res_blocks=1)
        if family == "anima":
            tokenizer(repo / "t5_tokenizer")
            fusion = d.AnimaTextConditioner(source_dim=32, target_dim=32, model_dim=32, num_layers=1,
                                            num_attention_heads=2, target_vocab_size=64, min_sequence_length=8)
            fusion.save_pretrained(repo / "text_conditioner")
            backbone = d.CosmosTransformer3DModel(
                num_attention_heads=2, attention_head_dim=16, num_layers=2, mlp_ratio=2, text_embed_dim=32,
                encoder_hidden_states_channels=32, adaln_lora_dim=16, max_size=(4,16,16), rope_scale=(1.,4.,4.))
        else:
            backbone = d.Krea2Transformer2DModel(
                num_layers=2, attention_head_dim=16, num_attention_heads=2, num_key_value_heads=1, intermediate_size=64,
                timestep_embed_dim=16, text_hidden_dim=32, text_num_attention_heads=2, text_num_key_value_heads=1,
                text_intermediate_size=64, num_layerwise_text_blocks=1, num_refiner_text_blocks=1, axes_dims_rope=(4,6,6))
        backbone.save_pretrained(repo / "transformer")
    vae.save_pretrained(repo / "vae")
    return repo


def write_job(root, repo, family):
    root.mkdir(exist_ok=True)
    data = root / "dataset"
    data.mkdir(exist_ok=True)
    for n, shape in enumerate([(64,64), (80,48), (48,80)]):
        Image.new("RGB", shape, (105+n*20,45,170)).save(data / f"{n}.png")
        (data / f"{n}.txt").write_text(["red fox", "soft tree", "night"][n], encoding="utf-8")
    cfg = dict(schemaVersion=3, mode="engine", steps=3, modelPackId=family, seed=851, deterministic=True,
               datasets=[dict(localPath=str(data), resolution=[64])], batchSize=1, gradAccum=2,
               network=dict(type="lora", linearDim=2, linearAlpha=2), optimizer=dict(type="adamw", lr=0.002),
               runtime=dict(mixedPrecision="fp32", savePrecision="fp32", quantizeMode="none", gradientCheckpointing=True),
               packOptions=dict(maxTextLength=12), diffusion=dict(noiseScheduler="flowmatch"),
               bucketing=dict(minRes=32, maxRes=96, step=16),
               saving=dict(saveEverySteps=0, saveStateOnEnd=True),
               sampling=dict(enabled=True, every=3, steps=2, width=64, height=64, prompts=["red fox"], guidanceScale=2.0),
               caching=dict(cacheLatents=True, cacheLatentsToDisk=True, cacheTextEmbeddings=True))
    assets = {"repo": str(repo)}
    proof = dict(schemaVersion=1, accepted=True, family=family, artifactSha256=resolve_source(family,assets).fingerprint(),
                 variant="raw" if family=="krea2" else "base", source="fixture-only")
    for name, value in (("config", cfg), ("assets", assets), ("provenance", proof)):
        (root / f"{name}.json").write_text(json.dumps(value),encoding="utf8")
    return cfg
