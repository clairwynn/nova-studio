"""CPU-only smoke checks for real AdamW updates split across optimizer groups and pages."""
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from training_fixture import Batches, FINGERPRINT, TARGETS, compute_loss, config, tiny, torch
from stelaxis_train import trainer
from stelaxis_train.memory import step_offloaded
from stelaxis_train.smoke import _Witness


class OffloadWitness(unittest.TestCase):
    def smoke(self):
        cfg = config()
        cfg["runtime"]["cpuOffload"] = True
        cfg["network"].update(networkDropout=0, rankDropout=0)
        with tempfile.TemporaryDirectory() as root:
            return trainer.smoke_one_step(cfg, model=tiny(), target_modules=TARGETS, batches=Batches(),
                                          compute_loss=compute_loss, run_dir=root, fingerprint=FINGERPRINT)

    def test_real_smoke_counts_one_complete_pass_over_lora_groups(self):
        real_loss = trainer._loss

        def select_paged_step(job, fn):
            loss = real_loss(job, fn)
            # Only select the CUDA dispatch branch after CPU backpropagation.
            # Tensors, process group, state transfers and real AdamW steps stay on CPU.
            job.device = SimpleNamespace(type="cuda")
            return loss

        def observe_pages(optimizer):
            groups = optimizer.param_groups
            active = [p for group in groups for p in group["params"] if p.grad is not None]
            self.assertGreaterEqual(len(groups), 2)
            self.assertTrue(all(p.device.type == "cpu" for p in active))
            pages = []
            handle = optimizer.register_step_post_hook(
                lambda opt, *_: pages.append([id(p) for p in opt.param_groups[0]["params"]]))
            try:
                step_offloaded(optimizer, limit=1)
            finally:
                handle.remove()
            self.assertIs(optimizer.param_groups, groups)
            self.assertGreater(len(pages), len(groups))
            self.assertCountEqual([pid for page in pages for pid in page], [id(p) for p in active])
            self.assertTrue(all(optimizer.state[p]["step"].item() == 1 for p in active))

        with patch.object(trainer, "_loss", select_paged_step), patch.object(
                trainer, "step_offloaded", wraps=observe_pages) as paged:
            result = self.smoke()
        paged.assert_called_once()
        self.assertEqual([result[key] for key in ("forwardSteps", "backwardSteps", "optimizerSteps")], [2, 2, 1])
        self.assertEqual((result["startStep"], result["endStep"]), (0, 1))
        self.assertGreater(result["gradNorm"], 0)
        self.assertGreater(result["maxUpdateRatio"], 0)

    def test_cpu_flag_alone_does_not_allow_extra_steps(self):
        def double_step(_group, optimizer):
            optimizer.step()
            optimizer.step()

        with patch.object(trainer, "step_offloaded", side_effect=AssertionError("paged on CPU")):
            self.assertEqual(self.smoke()["optimizerSteps"], 1)
            with patch.object(trainer.parallel.Group, "step", double_step):
                with self.assertRaisesRegex(RuntimeError, "one verified optimizer update"):
                    self.smoke()

    @staticmethod
    def job():
        with torch.random.fork_rng(devices=[]):
            model = torch.nn.Linear(2, 1)
        model.register_parameter("unused", torch.nn.Parameter(torch.ones(1)))
        model(torch.zeros(1, 2)).sum().backward()  # weight.grad is zero, bias.grad is one, unused.grad is None
        members = {name: SimpleNamespace(tensor=p) for name, p in model.named_parameters()}
        optimizer = torch.optim.AdamW([{"params": [model.weight, model.unused]}, {"params": [model.bias]}])
        return SimpleNamespace(model=model, optimizer=optimizer, network=SimpleNamespace(adapters={}, members=members),
                               device=SimpleNamespace(type="cuda"), cfg={"runtime": {"cpuOffload": True}}, micro=1)

    @staticmethod
    def page(job, *params):
        group = {**job.optimizer.param_groups[0], "params": list(params)}
        with patch.object(job.optimizer, "param_groups", [group]):
            job.optimizer.step()

    def test_zero_valued_gradient_counts_but_unused_parameter_is_excluded(self):
        job = self.job()
        with _Witness(job) as witness:
            witness.prepare_step()
            step_offloaded(job.optimizer)
        self.assertEqual(witness.updates, 1)
        self.assertEqual(set(job.optimizer.state), {job.model.weight, job.model.bias})

    def test_one_page_with_multiple_tensors_can_clear_grads_during_step(self):
        job = self.job()
        job.optimizer = torch.optim.AdamW(job.model.parameters())
        handle = job.optimizer.register_step_post_hook(lambda opt, *_: opt.zero_grad(set_to_none=True))
        try:
            with _Witness(job) as witness:
                witness.prepare_step()
                step_offloaded(job.optimizer)
        finally:
            handle.remove()
        self.assertEqual(witness.updates, 1)
        self.assertEqual(set(job.optimizer.state), {job.model.weight, job.model.bias})
        self.assertTrue(all(p.grad is None for p in job.model.parameters()))

    def test_no_calls_or_skipped_zero_gradient_cannot_complete_a_step(self):
        for skip_all in (True, False):
            job = self.job()
            with self.subTest(skip_all=skip_all), self.assertRaisesRegex(RuntimeError, "incomplete offloaded"):
                with _Witness(job) as witness:
                    witness.prepare_step()
                    if not skip_all:
                        self.page(job, job.model.bias)

    def test_snapshot_rejects_empty_missing_and_repeated_members(self):
        for case in ("empty", "missing", "duplicate"):
            job = self.job()
            params = job.optimizer.param_groups[0]["params"]
            if case == "empty":
                job.optimizer.zero_grad(set_to_none=True)
            elif case == "missing":
                params.remove(job.model.weight)
            else:
                params.append(job.model.weight)
            with self.subTest(case=case), self.assertRaisesRegex(RuntimeError, "parameter coverage"):
                with _Witness(job) as witness:
                    witness.prepare_step()

    def test_rejects_duplicate_unknown_empty_and_gradless_chunks(self):
        for case in ("repeat", "repeat_after_complete", "within", "foreign", "unused", "cleared", "empty"):
            job = self.job()
            weight, bias = job.model.weight, job.model.bias
            other = torch.nn.Parameter(torch.ones(1))
            other.grad = torch.ones_like(other)
            chunks = {"repeat": [(weight,), (weight,)], "repeat_after_complete": [(weight,), (bias,), (weight,)],
                      "within": [(weight, weight)], "foreign": [(other,)], "unused": [(job.model.unused,)],
                      "cleared": [(weight,)], "empty": [()]}
            with self.subTest(case=case), self.assertRaisesRegex(RuntimeError, "offloaded optimizer chunk"):
                with _Witness(job) as witness:
                    witness.prepare_step()
                    if case == "cleared":
                        weight.grad = None
                    for chunk in chunks[case]:
                        self.page(job, *chunk)

    def test_pre_and_post_hooks_must_observe_the_same_parameters(self):
        job = self.job()
        with self.assertRaisesRegex(RuntimeError, "unmatched offloaded optimizer chunk"):
            with _Witness(job) as witness:
                witness.prepare_step()
                handle = job.optimizer.register_step_pre_hook(
                    lambda opt, *_: opt.param_groups[0].update(params=[job.model.bias]))
                try:
                    self.page(job, job.model.weight)
                finally:
                    handle.remove()
        step_offloaded(job.optimizer)  # failed smoke removed its hooks


if __name__ == "__main__":
    unittest.main()
