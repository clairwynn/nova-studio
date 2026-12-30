"""Tiny CPU checks for model-pack batching and dtype contracts."""
from types import SimpleNamespace
import unittest

import torch
from torch import nn

from stelaxis_train.model_packs import conditioning
from stelaxis_train.model_packs.builtin.anima.adapter import Pack as AnimaPack
from stelaxis_train.model_packs.moss_transformer import MossBackbone


def tiny():
    torch.manual_seed(11)
    return MossBackbone(dim=16, ffn_dim=24, freq_dim=8, latent_channels=3,
                        num_heads=2, num_layers=2, text_dim=5)


class FamilyBatches(unittest.TestCase):
    def test_moss_ragged_batch_matches_single_rows_and_calls_one_block(self):
        model = tiny().eval()
        latents = torch.randn(3, 3, 2, 3)
        captions = torch.randn(3, 6, 5)
        masks = torch.tensor([[0, 1, 1, 0, 1, 0], [1, 1, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0]], dtype=torch.bool)
        captions[~masks] = float("nan")
        times = torch.tensor([.25, .55, .75])
        observed = []
        close = model.layers[0].register_forward_pre_hook(lambda _, inputs: observed.append(inputs[0].shape[0]))
        with torch.no_grad():
            actual = model(latents, times, captions, masks, return_dict=True)["sample"]
            close.remove()
            expected = torch.cat([
                model(latents[row:row+1], times[row:row+1], captions[row, masks[row]][None])[0]
                for row in range(3)
            ])
        self.assertEqual(observed, [3])
        self.assertTrue(bool(torch.isfinite(actual).all()))
        torch.testing.assert_close(actual, expected, atol=1e-6, rtol=2e-5)

    def test_moss_checkpoint_gradients_and_masked_text(self):
        model = tiny()
        model.enable_gradient_checkpointing()
        latents = torch.randn(2, 3, 2, 3, requires_grad=True)
        captions = torch.randn(2, 4, 5, requires_grad=True)
        valid = torch.tensor([[1, 0, 1, 1], [0, 1, 0, 0]], dtype=torch.bool)
        prediction = model(latents, .4, captions, valid, skip_layers=(1,))[0]
        prediction.square().mean().backward()
        self.assertTrue(bool((latents.grad.abs() > 0).any()))
        self.assertTrue(bool((captions.grad[valid].abs() > 0).any()))
        self.assertEqual(int(captions.grad[~valid].count_nonzero()), 0)
        self.assertIsNone(model.layers[1].proj["q"].weight.grad)

    def test_moss_can_store_qk_norms_in_float32_without_changing_projection_dtype(self):
        model = tiny().to(torch.bfloat16).eval()
        model.keep_attention_norms_fp32()
        for block in (*model.text_embedder.blocks, *model.layers):
            self.assertEqual(block.q_norm.weight.dtype, torch.float32)
            self.assertEqual(block.k_norm.weight.dtype, torch.float32)
        self.assertEqual(model.layers[0].proj["q"].weight.dtype, torch.bfloat16)
        with torch.no_grad():
            signal = model(torch.randn(2, 3, 2, 2, dtype=torch.bfloat16), .4,
                           torch.randn(2, 2, 5, dtype=torch.bfloat16))[0]
        self.assertEqual(signal.dtype, torch.bfloat16)
        self.assertTrue(bool(torch.isfinite(signal).all()))

    def test_moss_groups_recurrent_text_batches_without_padding(self):
        class Tokenizer:
            def apply_chat_template(self, messages, **kwargs):
                return messages[0]["content"]

            def __call__(self, texts, **kwargs):
                enc = [[int(n) for n in text] for text in texts]
                maxlen = max(map(len, enc))
                # Left padding intentionally forces selection by the mask.
                tokens = torch.tensor([[99] * (maxlen - len(row)) + row for row in enc])
                return {"input_ids": tokens, "attention_mask": tokens != 99}

        class Encoder(nn.Module):
            def __init__(self):
                super().__init__()
                self.scale = nn.Parameter(torch.ones(1))
                self.calls = []

            def forward(self, *, input_ids, use_cache, return_dict):
                self.calls.append(tuple(input_ids.shape))
                values = input_ids.float().cumsum(1).unsqueeze(-1) * self.scale
                return SimpleNamespace(last_hidden_state=values)

        encoder = Encoder()
        modules = SimpleNamespace(trainable=SimpleNamespace(text_encoder=encoder), tokenizer=Tokenizer())
        output = conditioning.moss(["12", "333", "45", "6"], modules, 96)
        self.assertEqual(encoder.calls, [(1, 1), (2, 2), (1, 3)])
        torch.testing.assert_close(output.embeds.squeeze(2), torch.tensor([[1., 3., 0.], [3., 6., 9.],
                                                                            [4., 9., 0.], [6., 0., 0.]]))
        torch.testing.assert_close(output.mask, torch.tensor([[1, 1, 0], [1, 1, 1], [1, 1, 0], [1, 0, 0]], dtype=torch.bool))
        output.embeds.sum().backward()
        self.assertGreater(encoder.scale.grad.item(), 0.)

    def test_anima_padding_is_per_batch_and_single_frame_is_checked(self):
        model = AnimaPack()
        observed = []

        def prediction(**kwargs):
            observed.append(kwargs["padding_mask"])
            return (kwargs["hidden_states"] * 2,)

        base = torch.rand(3, 4, 2, 3)
        cond = SimpleNamespace(embeds=torch.rand(3, 4, 8))
        modules = SimpleNamespace(trainable=SimpleNamespace(transformer=prediction))
        result = model.predict(base, torch.tensor([1., .5, 0.]), cond, modules)
        torch.testing.assert_close(result, base * 2)
        self.assertEqual(observed[0].shape, (3, 1, 2 * model.downsample, 3 * model.downsample))
        self.assertEqual(int(observed[0].count_nonzero()), 0)


if __name__ == "__main__":
    unittest.main()
