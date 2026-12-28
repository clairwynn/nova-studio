import re
from ... import conditioning
from ...base import BaseModelPack
from ...latents import krea_image, krea_sequence


class Pack(BaseModelPack):
    pack_id = "krea2"
    cfg_origin = "positive"

    def encode_text(self, captions, components):
        return conditioning.krea(captions, components, components.options.get("maxTextLength", self.default_length))

    def eligible(self, name):
        return bool(re.fullmatch(
            r"transformer_blocks\.\d+\.(attn\.(to_q|to_k|to_v|to_gate|to_out\.0)|ff\.(gate|up|down))", name))

    def predict(self, latents, times, cond, modules):
        tokens, coords = krea_sequence(latents, cond.embeds.size(1))
        result = modules.trainable.transformer(hidden_states=tokens, encoder_hidden_states=cond.embeds,
                                               timestep=times.to(latents), position_ids=coords,
                                               encoder_attention_mask=cond.mask, return_dict=False)[0]
        return krea_image(result, *latents.shape[2:])
