import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it } from 'vitest';
import { buildWatchdogInstall, buildWatchdogUpdate } from '../src/watchdogScripts.js';

it('confirms cancellation and rejects a delayed install even if install and cancel were issued in one tick', () => {
  const install = buildWatchdogInstall(path.resolve(__dirname, '..'), {
    hardware: 'L4', deadlineEpoch: 123, idleTimeoutSec: null, graceSec: 20,
  });
  const cancel = buildWatchdogUpdate({ cancelled: true, deadline_epoch: null, idle_timeout_s: null });
  const result = spawnSync(process.platform === 'win32' ? 'python.exe' : 'python3', ['-I', '-B', '-S', '-c', `
import json, os, sys, tempfile, subprocess
from pathlib import Path
from unittest.mock import Mock, patch

def offline(event, _args):
    if event.startswith(("socket.", "subprocess.", "os.kill", "os.system", "os.spawn", "os.exec")):
        raise RuntimeError("external activity blocked")

sys.addaudithook(offline)
if os.name != "posix":
    sys.modules["fcntl"] = Mock()
install, cancel = json.load(sys.stdin)
with tempfile.TemporaryDirectory() as tmp, patch("subprocess.Popen") as launch:
    def execute(source):
        assert 'base = "/root/.stelaxis"' in source
        exec(compile(source.replace('base = "/root/.stelaxis"', 'base = fixture_dir'), '<timer>', 'exec'), {"fixture_dir": tmp})
    execute(install)
    config = Path(tmp) / "watchdog.json"
    assert json.loads(config.read_text())["expected_hardware"] == "L4"
    execute(cancel)
    assert json.loads(config.read_text())["cancelled"] is True
    try:
        execute(install)
    except RuntimeError as error:
        assert "superseded" in str(error)
    else:
        raise AssertionError("late installation rearmed a cancelled timer")
    launch.assert_called_once()
    assert json.loads(config.read_text())["deadline_epoch"] is None
`], { input: JSON.stringify([install, cancel]), encoding: 'utf8', timeout: 10_000, windowsHide: true });
  expect(result.status, result.stderr || result.error?.message).toBe(0);
  expect(result.stdout).toContain('STELAXIS_WATCHDOG_UPDATED');
});
