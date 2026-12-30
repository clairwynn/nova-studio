"""Exercise only synthetic CLI files under an isolated temporary directory."""

import contextlib
import importlib
import io
import json
import pathlib
import sys
import tempfile

scripts = pathlib.Path(sys.argv[1])
sys.path.insert(0, str(scripts))
patch = importlib.import_module("patch_colab_cli")
ws, execution, drive = patch.PATCHES


def run(mode, expected_exit):
    sys.argv = ["patch_colab_cli.py", mode]
    text = io.StringIO()
    with contextlib.redirect_stdout(text):
        assert patch.main() == expected_exit
    return json.loads(text.getvalue())


with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    paths = [root / relative for relative, *_ in patch.PATCHES]
    for file in paths:
        file.parent.mkdir(parents=True, exist_ok=True)
    patch.find_file = lambda relative: root / relative
    versions = {"cli": "0.8.2.dev8", "kernel": "0.9.0", "requiredKernel": "0.9.0"}
    patch.distribution_versions = lambda: versions

    prefix = "class Client:\n    def _run_websocket(self):\n        self.kernel_socket.run_forever(ping_interval=30, reconnect=2)\n"
    prefix += "    def start_channels(self):\n"
    originals = [prefix + ws[2], "def run():\n" + execution[2] + "        raise\n",
                 "def invoke():\n    if True:\n        if True:\n" + drive[2]]
    legacy_exec = originals[1].replace(execution[2], execution[3]).replace("STELAXIS-PATCH", "NOVA-PATCH")
    for file, data in zip(paths, originals):
        file.write_text(data, encoding="utf-8")
    run("--apply", 0)
    assert "ping_interval=30, reconnect=2" in paths[0].read_text(encoding="utf-8")
    assert "if ws is self.kernel_socket" in paths[0].read_text(encoding="utf-8")
    paths[1].write_text(legacy_exec, encoding="utf-8")
    paths[1].with_suffix(".py.nova-orig").write_text(originals[1], encoding="utf-8")
    paths[1].with_suffix(".py.stelaxis-orig").unlink()
    patch4 = paths[0].read_text(encoding="utf-8")
    old_ws = patch4.replace("STELAXIS-PATCH-V4", "NOVA-PATCH-V3").replace("_stelaxis_", "_nova_")
    paths[0].write_text(old_ws, encoding="utf-8")
    paths[0].with_suffix(".py.nova-orig").write_text(old_ws.replace("V3", "V2"), encoding="utf-8")
    snapshot = {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}
    assert run("--status", 0)["state"] == "legacy_active"
    assert snapshot == {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}
    assert run("--apply", 0)["state"] == "active"
    assert paths[0].read_text(encoding="utf-8") == patch4
    versions["kernel"] = "0.8.0"
    mismatch = run("--status", 0)
    assert mismatch["state"] == "degraded" and mismatch["dependencyMismatch"]
    assert run("--rollback", 0)["ok"]
    assert [p.read_text(encoding="utf-8") for p in paths] == originals
    paths[1].with_suffix(".py.stelaxis-orig").unlink()
    paths[1].with_suffix(".py.nova-orig").write_text(legacy_exec, encoding="utf-8")
    paths[1].write_text(legacy_exec, encoding="utf-8")
    assert run("--rollback", 1)["results"][1]["status"] == "rollback_unavailable"
    assert paths[1].read_text(encoding="utf-8") == legacy_exec
    print("synthetic patch round trip passed")
