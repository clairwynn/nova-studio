"""Two real Gloo workers, including resume equivalence and a single control owner."""
import os
from pathlib import Path
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path[0:0] = [str(HERE), str(HERE.parents[1] / "runtime")]
from stelaxis_train.workers import process_group, strategy, supervise


def exercise(root, mode):
    import torch
    import torch.distributed as dist
    from safetensors.torch import load_file
    from training_fixture import config, execute
    from stelaxis_train.checkpoints.codec import decode

    cfg = config(6)
    cfg["runtime"].update(distributedMode=mode, numProcesses=2,
                          distributedArgs={"backend": "gloo", "timeoutSec": 150})
    with process_group(cfg["runtime"]):
        print("workers ready", mode, flush=True)
        events = {1: {"patch_params": {"requestId": "change", "lr": .007}},
                  2: {"sample_now": {"requestId": "image", "prompt":"test", "guidanceScale": 4, "width": 64, "height": 64, "steps": 4}}}
        result, _, source, stream = execute(root / "direct", cfg, events)
        split, _, _, part = execute(root / "split", cfg, events | {3: {"pause": {"requestId": "pause"}}})
        assert result.exit_code == 0 and split.exit_code == 75 and split.step == 3
        resumed, _, _, after = execute(root / "recovered", cfg | {"resumeStatePath": str(split.state_path)})
        assert result.step == resumed.step == 6
        assert len(list((root / "direct/output/samples").glob("*.png"))) == 1
        assert len(list((root / "split/control/processed").glob("*.json"))) == 3
        if dist.get_rank() == 0:
            assert stream.losses == part.losses + after.losses
            assert len(stream.losses) == 6 and len(part.losses) == 3
            assert len([e for e in stream.records if e.get("status") == "completed"]) == 1
        else:
            assert not stream.records and not after.records
        weights = load_file(str(result.weights_path))
        replay = load_file(str(resumed.weights_path))
        assert weights and all(torch.equal(v, replay[k]) for k, v in weights.items())
        assert any(v.abs().sum().item()>0 for k, v in weights.items() if "lora_B" in k)
        states = decode(split.state_path)["random"]["per_rank"]
        if mode == "fsdp":
            shards = decode(split.state_path)["optimizer"]["per_rank"]
            assert len(shards) == 2
            for shard in shards:
                states_for_rank = list(shard["slots"]["state"].values())
                assert any(not torch.equal(slot["exp_avg"],slot["exp_avg_sq"]) for slot in states_for_rank)
        assert len(states) == 2 and not torch.equal(states[0]["torch"], states[1]["torch"])
        assert source.cursor == 12
        dist.barrier()
        print(mode, "rank", dist.get_rank(), "6 == 3+3, same weights and losses, one writer", flush=True)


class Parallel(unittest.TestCase):
    def test_distributed_options(self):
        for cfg in ({"distributedMode": "single", "numProcesses": 2},
                    {"distributedMode": "ddp", "numProcesses": 1},
                    {"distributedMode": "fsdp", "numProcesses": 2, "distributedArgs": {"url": "unused"}},
                    {"distributedMode": "deepspeed", "numProcesses": 2, "distributedArgs": {"zero_optimization": {"stage": 3}}}):
            with self.assertRaises(ValueError):
                strategy(cfg)
        self.assertEqual(strategy({"distributedMode": "deepspeed", "numProcesses": 2}), ("deepspeed", 2))

    def test_two_process(self):
        modes = [os.environ["STELAXIS_TEST_STRATEGY"]] if os.getenv("STELAXIS_TEST_STRATEGY") else ["ddp","fsdp"]
        for mode in modes:
            with self.subTest(mode=mode):
                self.run_workers(mode)

    def run_workers(self, mode):
        runtime = {"distributedMode": mode, "numProcesses": 2, "distributedArgs":{"timeoutSec": 120}}
        settings = dict(os.environ, CUDA_VISIBLE_DEVICES="", HF_HUB_OFFLINE="1", OMP_NUM_THREADS="1", MKL_NUM_THREADS="1")
        with tempfile.TemporaryDirectory() as tmp:
            command = [sys.executable, "-I", "-B", "-X", "utf8", str(Path(__file__).resolve()), "worker", str(Path(tmp).resolve()), mode]
            self.assertEqual(supervise(runtime, command, HERE, env=settings), 0)


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "worker":
        exercise(Path(sys.argv[2]), sys.argv[3])
    else:
        unittest.main(verbosity=2)
