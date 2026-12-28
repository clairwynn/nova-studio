"""Check shape, masks and gradients with CPU stand-ins for the two optional GPU kernels."""
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from training_fixture import torch
from torch.nn import functional as F
from stelaxis_train.memory import attention


class AttentionDispatch(unittest.TestCase):
    def test_masks_gqa_and_backprop(self):
        for name in ("sage", "xformers"):
            with self.subTest(name=name):
                self._compare(name)

    def _compare(self, backend):
        original = F.scaled_dot_product_attention
        mask = torch.tensor([[True, False, True], [True, True, False]])
        q = torch.randn(1, 4, 2, 8, requires_grad=True)
        k = torch.randn(1, 2, 3, 8, requires_grad=True)
        v = torch.randn_like(k, requires_grad=True)
        expected = original(q, k.repeat_interleave(2, 1), v.repeat_interleave(2, 1), mask, scale=.25)
        reference = torch.autograd.grad(expected.square().sum(), (q, k, v))
        calls = []

        def sage(a, b, c, *, tensor_layout, attn_mask, sm_scale):
            calls.append("sage")
            self.assertEqual(tensor_layout, "HND")
            return original(a, b, c, attn_mask, scale=sm_scale)

        def xops(a, b, c, *, attn_bias, p, scale):
            calls.append("xformers")
            self.assertEqual(attn_bias.stride(-2) % 8, 0)
            values = [t.transpose(1, 2) for t in (a, b, c)]
            return original(*values, attn_bias, p, scale=scale).transpose(1, 2)

        fake = {"sageattention": SimpleNamespace(sageattn=sage),
                "sageattention.core": SimpleNamespace(sageattn_qk_int8_pv_fp16_triton=sage),
                "xformers": SimpleNamespace(ops=SimpleNamespace(memory_efficient_attention=xops))}
        with patch.dict(sys.modules, fake), attention({"attentionBackend": backend}):
            out = F.scaled_dot_product_attention(q, k, v, attn_mask=mask, enable_gqa=True, scale=.25)
            observed = torch.autograd.grad(out.square().sum(), (q, k, v))
        self.assertIs(original, F.scaled_dot_product_attention)
        self.assertEqual(calls, [backend])
        torch.testing.assert_close(out, expected)
        for actual, target in zip(observed, reference, strict=True):
            torch.testing.assert_close(actual, target)

    def test_sage_rejects_unsupported_dropout(self):
        t = torch.zeros(1, 1, 2, 8)
        with self.assertRaisesRegex(ValueError, "dropout"), attention({"attentionBackend": "sage"}):
            F.scaled_dot_product_attention(t, t, t, dropout_p=.1)
