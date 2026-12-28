"""Image-only conditioning. No remote code or downloaded pipeline is executed."""
from __future__ import annotations

from dataclasses import dataclass

import torch
from torch.nn.utils.rnn import pad_sequence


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
    rows = []
    for prompt in prompts:
        # A padded input changes the recurrent layers of the Qwen3.5 language model.
        chat = [{"role": "user", "content": prompt}]
        text = modules.tokenizer.apply_chat_template(chat, tokenize=False, enable_thinking=True,
                                                     add_generation_prompt=True)
        ids, valid = _inputs(modules.tokenizer(text, max_length=maximum, padding=False,
                                               truncation=True, return_tensors="pt"), device)
        tokens = ids[valid.bool()]
        if not tokens.numel():
            raise ValueError("empty MOSS prompt encoding")
        out = encoder(input_ids=tokens.unsqueeze(0), use_cache=False, return_dict=True)
        rows.append(out.last_hidden_state[0])
    padded = pad_sequence(rows, batch_first=True)
    sizes = torch.tensor([len(row) for row in rows], device=device)
    return TextCond(padded, torch.arange(padded.size(1), device=device)[None] < sizes[:, None])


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
