"""CPU state and scheduler regressions for the legacy optimizer implementations."""
import copy
import os
import sys
import unittest

import torch

from stelaxis_train.optimizers.automagic import Automagic
from stelaxis_train.optimizers.native import CAME, ScheduleFreeAdamW

if wheel := os.environ.get("STELAXIS_TEST_PRODIGY_WHEEL"):
    sys.path.insert(1, wheel)
from prodigyopt import Prodigy
from stelaxis_train.optimizers.prodigy8 import Prodigy8bit, _pack, _restore


class Optimizers(unittest.TestCase):
    def test_finite_bias_corrected_updates_and_true_zero_rate(self):
        from stelaxis_train.optimizers.automagic2 import Automagic2
        from stelaxis_train.optimizers.automagic3 import Automagic3
        for cls in (Automagic2, Automagic3):
            for shape in [(4,), (4, 4)]:
                for decay in (-0.8, None):
                    with self.subTest(optimizer=cls.__name__, shape=shape, decay=decay):
                        p = torch.nn.Parameter(torch.ones(shape))
                        opt = cls([p], lr=.02, max_lr=.1, beta2=.999, lr_bump=.001,
                                  clip_threshold=100., decay_rate=decay)
                        p.grad = torch.full_like(p, .25)
                        opt.step()
                        torch.testing.assert_close(p, torch.full_like(p,.98))
                        opt.param_groups[0]["lr"] = 0.
                        before = p.detach().clone()
                        opt.step()
                        self.assertTrue(torch.equal(p, before))

    def test_automagic3_preserves_bf16_state_and_hidden_rate_after_resume(self):
        from stelaxis_train.optimizers.automagic3 import Automagic3
        p = torch.nn.Parameter(torch.ones((5, 7), dtype=torch.bfloat16))
        opt = Automagic3([p], lr=.001, polarity_history=3, lr_bump=.0001, use_stochastic_rounding=False)
        for _ in range(5):
            p.grad = torch.ones_like(p)
            opt.step()
        self.assertGreater(opt.state[p]["lr"].item(), .001)
        q = torch.nn.Parameter(p.detach().clone())
        other = Automagic3([q], lr=.001)
        other.load_state_dict(copy.deepcopy(opt.state_dict()))
        for key in ("lr", "exp_avg_sq_col", "exp_avg_sq_row", "sign_history"):
            self.assertEqual(opt.state[p][key].dtype, other.state[q][key].dtype)
            self.assertTrue(torch.equal(opt.state[p][key], other.state[q][key]))
        p.grad = torch.ones_like(p)
        q.grad = p.grad.clone()
        other.step()
        opt.step()
        self.assertTrue(torch.equal(p, q))

    def test_automagic_preserves_coordinate_ratios_at_low_lr_and_zero(self):
        p = torch.nn.Parameter(torch.ones(2))
        opt = Automagic([p], lr=.001, min_lr=.0001, max_lr=.01, lr_bump=.0001)
        for grad in ([1., 1.], [1., -1.]):
            p.grad = torch.tensor(grad)
            opt.step()
        before = opt.state[p]["rates"].clone()
        opt.param_groups[0].update(lr=0.)
        fixed = p.detach().clone()
        p.grad = torch.zeros_like(p)
        opt.step()
        torch.testing.assert_close(p, fixed)
        opt.param_groups[0].update(lr=.000001)
        opt.step()
        torch.testing.assert_close(opt.state[p]["rates"], before * .001)
        self.assertGreater(float(opt.state[p]["rates"][0]), float(opt.state[p]["rates"][1]))

    def test_automagic_uses_nominal_schedule_rate_for_adaptive_bounds(self):
        p = torch.nn.Parameter(torch.ones(2))
        optimizer = Automagic([p], lr=.0001, min_lr=.0001, max_lr=.002, lr_bump=.001)
        group = optimizer.param_groups[0]
        group["initial_lr"] = .001
        p.grad = torch.ones_like(p)
        optimizer.step()
        optimizer.step()
        torch.testing.assert_close(optimizer.state[p]["rates"], torch.full_like(p, .0002))
        group["lr"] = group["initial_lr"]
        optimizer.step()
        torch.testing.assert_close(optimizer.state[p]["rates"], torch.full_like(p, .002))

    def test_automagic_fixed_beta_is_bias_corrected_for_factored_and_plain_states(self):
        for shape in ((4,), (2, 2)):
            p = torch.nn.Parameter(torch.ones(shape))
            opt = Automagic([p], lr=.001, beta2=.999, clip_threshold=1e5)
            p.grad = torch.full_like(p, .5)
            opt.step()
            torch.testing.assert_close(p, torch.full_like(p, .999))

    def test_came_first_step_and_fp32_resume(self):
        for shape, expected in (((4,), .99), ((2, 2), 1 - .01 / .9)):
            p = torch.nn.Parameter(torch.ones(shape))
            opt = CAME([p], lr=.01)
            p.grad = torch.full_like(p, 2.)
            opt.step()
            torch.testing.assert_close(p, torch.full_like(p, expected))
            snapshot = copy.deepcopy(opt.state_dict())
            q = torch.nn.Parameter(p.detach().bfloat16())
            restored = CAME([q], lr=.01)
            restored.load_state_dict(snapshot)
            self.assertEqual(restored.state[q]["step"], 1)
            for key, value in restored.state[q].items():
                if isinstance(value, torch.Tensor):
                    self.assertEqual(value.dtype, torch.float32)
                    self.assertTrue(torch.equal(value, opt.state[p][key]))
            old = copy.deepcopy(snapshot)
            old["state"][0].pop("step")
            restored.load_state_dict(old)
            q.grad = torch.ones_like(q)
            restored.step()
            self.assertEqual(restored.state[q]["step"], -1)
            self.assertTrue(bool(torch.isfinite(q).all()))

    def test_schedule_free_can_take_the_external_warmup_only(self):
        a = torch.nn.Parameter(torch.ones(3))
        b = torch.nn.Parameter(a.detach().clone())
        planned = ScheduleFreeAdamW([a], lr=.03, warmup_steps=20)
        reference = ScheduleFreeAdamW([b], lr=.03, warmup_steps=0)
        planned.configure_external_warmup(5)
        for lr in (.003, .012, .03):
            for p, optimizer in ((a, planned), (b, reference)):
                optimizer.param_groups[0]["lr"] = lr
                p.grad = torch.ones_like(p)
                optimizer.step()
            torch.testing.assert_close(a, b)
        self.assertEqual(planned.param_groups[0]["external_warmup_steps"], 5)
        self.assertEqual(planned.param_groups[0]["warmup_steps"], 20)

    def test_prodigy_matches_reference_on_exactly_encodable_blocks(self):
        for first_beta in (.9, 0.):
            a = torch.nn.Parameter(torch.ones(256))
            b = torch.nn.Parameter(a.detach().clone())
            args = {"lr": .1, "d0": .001, "betas": (first_beta, .99), "use_bias_correction": True}
            candidate, baseline = Prodigy8bit([a], **args), Prodigy([b], **args)
            for value in (.25, -.125, .5, .25, .125, -.0625):
                a.grad, b.grad = torch.full_like(a, value), torch.full_like(b, value)
                candidate.step()
                baseline.step()
                torch.testing.assert_close(a, b, atol=1e-6, rtol=1e-5)
            self.assertAlmostEqual(candidate.param_groups[0]["d"], baseline.param_groups[0]["d"], delta=1e-6)
            second = candidate.state[a]["exp_avg_sq"]
            self.assertEqual(second["code"].dtype, torch.uint8)
            self.assertEqual(int(second["code"].max()), 255)

    def test_prodigy_preserves_fp32_master_and_migrates_signed_second_moment(self):
        p = torch.nn.Parameter(torch.ones(5, dtype=torch.bfloat16))
        candidate = Prodigy8bit([p], lr=.001, d0=.001)
        for _ in range(3):
            p.grad = torch.full_like(p, .25)
            candidate.step()
        self.assertTrue(torch.equal(p, torch.ones_like(p)))
        master = candidate.state[p]["master"]
        self.assertEqual(master.dtype, torch.float32)
        self.assertTrue(bool((master < 1.).all()))
        state = copy.deepcopy(candidate.state_dict())
        row = state["state"][0]
        row["exp_avg_sq"] = _pack(_restore(row["exp_avg_sq"], positive=True))
        q = torch.nn.Parameter(p.detach().clone())
        restored = Prodigy8bit([q], lr=.001, d0=.001)
        restored.load_state_dict(state)
        self.assertEqual(restored.state[q]["exp_avg_sq"]["code"].dtype, torch.uint8)
        self.assertEqual(restored.state[q]["exp_avg_sq"]["scale"].dtype, torch.float32)
        torch.testing.assert_close(restored.state[q]["master"], master)
        p.grad = torch.full_like(p, .25)
        q.grad = p.grad.clone()
        candidate.step()
        restored.step()
        torch.testing.assert_close(candidate.state[p]["master"], restored.state[q]["master"], rtol=1e-5, atol=1e-6)


if __name__ == "__main__":
    unittest.main()
