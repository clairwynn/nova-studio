"""Single-process CPU regressions for diffusion objectives."""
import unittest
import warnings

import torch

from stelaxis_train.losses import add_noise, prediction_loss
from stelaxis_train.losses.time_sampling import TimeProfile, resolve_time_profile, sample_times


def rng():
    return torch.Generator(device="cpu").manual_seed(301)


class Objective(unittest.TestCase):
    def setUp(self):
        self.clean = torch.zeros(3, 1, 2, 2)
        self.noise = torch.zeros_like(self.clean)
        self.times = torch.tensor([0., 0.01, 1.])

    def test_schedule_specific_damped_weights(self):
        batch = add_noise(self.clean, {}, noise=self.noise, timesteps=self.times)
        pred = torch.ones_like(batch.target)
        for key, value in (("minSnrGamma", 5.), ("debiasedEstimation", True)):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, key):
                prediction_loss(pred, batch, {key: value})
        for row, expected in enumerate((100., 100., 1.)):
            loss = prediction_loss(pred, batch, {"weightingScheme": "sigma_sqrt"},
                                   weights=torch.nn.functional.one_hot(torch.tensor(row), 3) * 3)
            self.assertAlmostEqual(loss.item(), expected, places=5)

    def test_ddpm_debias_caps_zero_snr_and_stays_monotonic(self):
        cfg = {"noiseScheduler": "ddpm", "debiasedEstimation": True}
        batch = add_noise(self.clean, cfg, noise=self.noise, timesteps=torch.tensor([0., .4, 1.]),
                          alphas_cumprod=torch.tensor([.999999, .5, 0.]))
        pred = torch.ones_like(batch.target)
        values = [prediction_loss(pred, batch, cfg,
                                  weights=torch.nn.functional.one_hot(torch.tensor(row), 3) * 3).item()
                  for row in range(3)]
        self.assertAlmostEqual(values[0], .001, delta=.00002)
        self.assertAlmostEqual(values[1], 1., places=5)
        self.assertAlmostEqual(values[2], 10., places=5)
        with self.assertRaisesRegex(ValueError, "requires flow matching"):
            prediction_loss(pred, batch, {"weightingScheme": "sigma_sqrt"})

    def test_multiscale_offset_is_added_at_requested_strength(self):
        shape = (2, 3, 6, 4)
        zeros = torch.zeros(shape)
        base = {"multiresNoiseIterations": 2}
        no_offset = add_noise(zeros, base, timesteps=torch.ones(2), generator=rng()).target
        result = add_noise(zeros, {**base, "noiseOffset": 1.75}, timesteps=torch.ones(2), generator=rng()).target
        generator = rng()
        for dimensions in (shape, (2, 3, 3, 2), (2, 3, 1, 1)):
            torch.randn(dimensions, generator=generator)
        expected = 1.75 * torch.randn((2, 3, 1, 1), generator=generator)
        torch.testing.assert_close(result - no_offset, expected.expand_as(result))
        pixel = add_noise(torch.zeros(1, 1, 1, 1), base, generator=rng()).target
        self.assertLessEqual(pixel.abs().item(), 1.00001)

    def test_flux_shift_combines_geometry_and_explicit_factor(self):
        clean = torch.zeros(64, 1, 8, 12)
        args = {"timestepSampling": "flux_shift", "timeProfile": {"tokens": 512, "baseShift": .2}}
        default = sample_times(clean, args, rng())
        doubled = sample_times(clean, {**args, "discreteFlowShift": 2 * 3.1582}, rng())
        torch.testing.assert_close(doubled.logit() - default.logit(), torch.full_like(default, torch.log(torch.tensor(2.))))
        profile = resolve_time_profile({"timeProfile": {"logitBlend": .3, "density": [2., 4.]}}, TimeProfile(tokens=9))
        self.assertEqual((profile.tokens, profile.logit_blend, profile.density), (9, .3, (.5, 1.)))
        for invalid in ({"maxTokens": 1}, {"density": [0., 0.]}, {"extra": 1}):
            with self.assertRaises(ValueError):
                resolve_time_profile({"timeProfile": invalid})

    def test_legacy_density_alias_is_visible(self):
        values = torch.empty(16, 3)
        with self.assertWarnsRegex(RuntimeWarning, "requires timestepSampling=mode"):
            legacy = sample_times(values, {"weightingScheme": "mode", "timestepSampling": "uniform"}, rng())
        with warnings.catch_warnings(record=True) as events:
            explicit = sample_times(values, {"weightingScheme": "mode", "timestepSampling": "mode"}, rng())
        self.assertFalse(events)
        torch.testing.assert_close(legacy, explicit)
        with self.assertRaisesRegex(ValueError, "conflicting"):
            sample_times(values, {"weightingScheme": "logit_normal", "timestepSampling": "shift"}, rng())


if __name__ == "__main__":
    unittest.main()
