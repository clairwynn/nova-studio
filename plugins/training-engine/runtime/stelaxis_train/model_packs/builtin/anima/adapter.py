import re
from ... import conditioning
from ...base import BaseModelPack


class Pack(BaseModelPack):
    pack_id = "anima"

    def encode_text(self, captions, components):
        return conditioning.anima(captions, components, components.options.get("maxTextLength", self.default_length))

    def eligible(self, name):
        return bool(re.fullmatch(
            r"transformer_blocks\.\d+\.(attn[12]\.(to_q|to_k|to_v|to_out\.0)|ff\.net\.(0\.proj|2))", name))

    def predict(self, latents, times, cond, modules):
        height, width = latents.shape[2:]
        padding = latents.new_zeros(1, 1, height * self.downsample, width * self.downsample)
        value = modules.trainable.transformer(hidden_states=latents.unsqueeze(2), timestep=times.to(latents),
                                              encoder_hidden_states=cond.embeds, padding_mask=padding,
                                              return_dict=False)[0]
        if value.ndim != 5 or value.size(2) != 1:
            raise ValueError("expected a single Anima prediction frame")
        return value.squeeze(2)

    def time_grid(self, count, device):
        raw = super().time_grid(count, device)
        return 3 * raw / (1 + 2 * raw)
