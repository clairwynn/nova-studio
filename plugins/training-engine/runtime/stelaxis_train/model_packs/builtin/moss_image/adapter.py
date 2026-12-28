import re
import torch

from ... import conditioning
from ...base import BaseModelPack


class Pack(BaseModelPack):
    pack_id = "moss_image"
    channels = 128
    downsample = 16
    default_length = 4096

    def encode_text(self, captions, components):
        return conditioning.moss(captions, components, components.options.get("maxTextLength", self.default_length))

    def eligible(self, name):
        return bool(re.fullmatch(r"layers\.\d+\.proj\.(q|k|v|o|ffn_up_gate|ffn_down)", name))

    def predict(self, latents, times, cond, modules):
        out = modules.trainable.transformer(hidden_states=latents, timestep=times.float() * 1000,
                                            encoder_hidden_states=cond.embeds, encoder_attention_mask=cond.mask,
                                            return_dict=False)
        return out[0]

    def time_grid(self, count, device):
        # Shift sampling once, then snap to the nearest point on the 1000-step training grid.
        grid = torch.linspace(1., 5 / 1004, count, device=device)
        ticks = (grid * 5000 / (1 + 4 * grid) - .5).ceil().clamp_(1, 1000).unique_consecutive()
        return torch.cat([ticks / 1000, ticks.new_zeros(1)])
