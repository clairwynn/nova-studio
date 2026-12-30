"""Image-only conditioning. No remote code or downloaded pipeline is executed."""
from __future__ import annotations

from dataclasses import dataclass

import torch
from torch.nn import functional as F


@dataclass
class TextCond:
    embeds: torch.Tensor
    mask: torch.Tensor | None = None

    def to(self, device, dtype):
        return TextCond(self.embeds.to(device=device, dtype=dtype), None if self.mask is None else self.mask.to(device))

    def tensors(self):
        return {"embeds": self.embeds, **({"mask": self.mask} if self.mask is not None else {})}


def _inputs(tokens, device):
    ids = tokens["input_ids"].to(device)
    bits = tokens["attention_mask"].to(device)
    if ids.ndim != 2 or ids.shape != bits.shape:
        raise ValueError("invalid tokenizer output")
    return ids, bits


def moss(prompts, modules, maximum):
    encoder = modules.trainable.text_encoder
    device = next(encoder.parameters()).device
    if not prompts:
        raise ValueError("empty MOSS prompt batch")
    texts = [modules.tokenizer.apply_chat_template([{"role": "user", "content": prompt}], tokenize=False,
                                                    enable_thinking=True, add_generation_prompt=True) for prompt in prompts]
    ids, valid = _inputs(modules.tokenizer(texts, max_length=maximum, padding="longest",
                                           truncation=True, return_tensors="pt"), device)
    if ids.size(0) != len(prompts):
        raise ValueError("invalid MOSS tokenizer batch")
    valid = valid.bool()
    lengths = valid.sum(1)
    if not bool((lengths > 0).all()):
        raise ValueError("empty MOSS prompt encoding")
    # Keep the recurrent text encoder unpadded; equal-length prompts share one forward.
    ordered = (~valid).to(torch.int32).argsort(dim=1, stable=True)
    tokens = ids.gather(1, ordered)
    widest = int(lengths.max())
    output = None
    for length in lengths.unique(sorted=True).tolist():
        rows = (lengths == length).nonzero(as_tuple=True)[0]
        selected = tokens.index_select(0, rows)[:, :length]
        hidden = encoder(input_ids=selected, use_cache=False, return_dict=True).last_hidden_state
        if hidden.ndim != 3 or hidden.shape[:2] != selected.shape:
            raise ValueError("invalid MOSS text encoder output")
        if output is None:
            output = hidden.new_zeros((len(prompts), widest, hidden.size(-1)))
        padded = F.pad(hidden, (0, 0, 0, widest - length))
        output = output.index_copy(0, rows, padded)
    return TextCond(output, torch.arange(widest, device=device)[None] < lengths[:, None])


# Krea's checkpoint was trained with a fixed instruction and 34-token prefix.
_KREA_INSTRUCTION = ("Describe the image by detailing the color, shape, size, texture, quantity, text, "
                     "spatial relationships of the objects and background:")
_PREFIX = "<|im_start|>system\n" + _KREA_INSTRUCTION + "<|im_end|>\n<|im_start|>user\n"
_SUFFIX = "<|im_end|>\n<|im_start|>assistant\n"


def krea(prompts, modules, maximum):
    encoder = modules.trainable.text_encoder
    device = next(encoder.parameters()).device
    tokenizer = modules.tokenizer
    if maximum < 6 or getattr(tokenizer, "padding_side", "right") != "right":
        raise ValueError("Krea 2 requires room for the suffix and right padding")
    head, before = _inputs(tokenizer([_PREFIX + t for t in prompts], max_length=maximum+29,
                                     truncation=True, padding="max_length", return_tensors="pt"), device)
    tail, after = _inputs(tokenizer([_SUFFIX] * len(prompts), return_tensors="pt"), device)
    if head.size(1) != maximum + 29 or tail.size(1) != 5 or not before[:, :34].all():
        raise ValueError("Krea 2 tokenizer template does not match the expected boundaries")
    valid = torch.cat([before, after], dim=1).bool()
    # Padding between prompt and suffix must not consume any mRoPE positions.
    positions = valid.long().cumsum(1).sub(1).clamp_min(0).expand(3, -1, -1)
    output = encoder(input_ids=torch.cat([head, tail], dim=1), attention_mask=valid,
                     position_ids=positions, output_hidden_states=True, use_cache=False, return_dict=True)
    features = [output.hidden_states[i][:, 34:] for i in range(2, 36, 3)]
    return TextCond(torch.stack(features, dim=2), valid[:, 34:])


def anima(prompts, modules, maximum):
    encoder = modules.trainable.text_encoder
    device = next(encoder.parameters()).device
    params = dict(padding="longest", truncation=True, return_tensors="pt", max_length=maximum)
    source, src_mask = _inputs(modules.tokenizer(prompts, **params), device)
    if source.size(1) == 0:
        source = source.new_zeros(len(prompts), 1)
        src_mask = src_mask.new_zeros(len(prompts), 1)
    target, dst_mask = _inputs(modules.t5_tokenizer(prompts, **params), device)
    qwen = encoder(input_ids=source, attention_mask=src_mask, use_cache=False, return_dict=True)
    hidden = qwen.last_hidden_state * src_mask.unsqueeze(2).to(qwen.last_hidden_state)
    fusion = modules.conditioner
    ref = next(fusion.parameters())
    result = fusion(source_hidden_states=hidden.to(ref), source_attention_mask=src_mask.to(ref.device),
                    target_input_ids=target.to(ref.device), target_attention_mask=dst_mask.to(ref.device))
    if not isinstance(result, torch.Tensor) or result.ndim != 3:
        raise ValueError("invalid Anima conditioning sequence")
    return TextCond(result)
