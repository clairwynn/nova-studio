"""Run only pure parsing and mocked timer checks, with no account storage, requests or WSL."""
import io
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
from unittest.mock import patch


def offline(event, _args):
    if event.startswith(("socket.", "subprocess.", "os.system", "os.spawn", "os.exec")):
        raise RuntimeError("external activity blocked")


sys.addaudithook(offline)
scripts = Path(__file__).resolve().parents[2] / "scripts"
before = list(sys.path)
protocol = io.StringIO()
requests = io.TextIOWrapper(io.BytesIO(b'{}\n{"op":"usage","args":[]}\nnot-json\n'))
with patch("sys.stdin", requests), patch("sys.stdout", protocol):
    helper = runpy.run_path(str(scripts / "stelaxis_account_helper.py"))
    assert helper["main"](["serve"]) == 0
assert before == sys.path
assert all(callable(helper[name]) for name in ("parse_token", "pending_backup", "read_account", "read_slot", "same_identity"))
responses = protocol.getvalue().splitlines()
assert len(responses) == 3
for line in responses:
    marker, record = line.split(" ", 1)
    assert marker == "__STELAXIS_RESULT__"
    parsed = json.loads(record)
    assert not parsed["ok"] and parsed["error"]["kind"] == "invalid_input"
usage = helper["_parse_usage"]
assert usage("{}")["balance"] is None
assert usage('{"currentBalance":null}')["stale"]
assert usage('{"currentBalance":0,"paidComputeUnitsBalance":5}')["balance"] == 0
assert usage('{"paidComputeUnitsBalance":"12.25"}')["balance"] == 12.25
for raw in (
    '{"currentBalance":true}', '{"currentBalance":-1}', '{"currentBalance":"NaN"}',
    '{"currentBalance":1e309}', '{"currentBalance":0,"currentBalance":80}',
    '{"currentBalance":50,"stale":true}', '{"currentBalance":50,"error":{"code":1}}',
):
    try:
        usage(raw)
    except ValueError:
        continue
    raise AssertionError("invalid usage accepted")

watchdog_class = runpy.run_path(str(scripts / "stelaxis_watchdog.py"))["Watchdog"]
with tempfile.TemporaryDirectory() as root:
    config = Path(root) / "timer.json"
    initial = {"cancelled": False, "expected_hardware": "L4", "runtime_addr": "mock.invalid", "log": str(Path(root) / "mock.log")}
    config.write_text(json.dumps(initial))
    watchdog = watchdog_class(str(config))
    watchdog.load()
    with patch("urllib.request.build_opener") as build, patch("subprocess.run") as probe:
        client = build.return_value
        for name in ("NVIDIA RTX PRO 6000 Blackwell", "NVIDIA G4", "RTX_PRO_6000", "A100", "L4\nG4", ""):
            probe.return_value.stdout = name
            assert not watchdog.release("deadline")
            client.open.assert_not_called()
        probe.side_effect = FileNotFoundError()
        assert not watchdog.release("deadline")
        client.open.assert_not_called()
        probe.side_effect = None
        probe.return_value.stdout = "NVIDIA L4"
        assert watchdog.matches_hardware()
        config.write_text(json.dumps({**initial, "cancelled": True}))
        assert not watchdog.release("deadline")
        client.open.assert_not_called()
        config.write_text(json.dumps(initial))

        def cancel_on_retry(*_):
            config.write_text(json.dumps({**initial, "cancelled": True}))

        client.open.side_effect = OSError("synthetic network failure")
        with patch("time.sleep", side_effect=cancel_on_retry):
            assert not watchdog.release("deadline")
        client.open.assert_called_once()

print("offline checks passed")
