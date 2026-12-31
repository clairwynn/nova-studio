import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it } from 'vitest';

it('binds the legacy stop RPC to a verified live account and tier, without calling any real service', () => {
  const fixture = String.raw`
import io, json, runpy, sys, time
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import Mock

def offline(event, _args):
    if event.startswith(("socket.", "subprocess.", "os.kill", "os.system", "os.spawn", "os.exec")):
        raise RuntimeError("external activity blocked")

sys.addaudithook(offline)
output = io.StringIO()
with redirect_stdout(output):
    helper = runpy.run_path(sys.argv[1])
cloud = helper["op_unassign"].__globals__
endpoint = "m-s-fixture"
approved = ["L4", "active", str(int(time.time() * 1000) + 30000)]
row = lambda hw, variant="GPU": SimpleNamespace(endpoint=endpoint, accelerator=hw, variant=variant)

def check(rows, proof=approved, changed_account=False, changed_slot=False, allowed=False):
    stop = Mock()
    client = SimpleNamespace(list_assignments=lambda: rows, unassign=stop)
    accounts = iter(["owner", "other" if changed_account else "owner"])
    slots = iter(["active", "other" if changed_slot else "active"])
    cloud.update(read_account=lambda _: next(accounts), read_slot=lambda: next(slots),
                 match_known=lambda value, _: value, same_identity=lambda a,b: a == b,
                 credential_for=lambda owner,slot: "fixture", colab_client=lambda _: (client, Mock()))
    payload = json.dumps(proof).encode("utf-8") if proof else None
    helper["_dispatch"]("unassign", ["owner", endpoint], payload)
    response = json.loads(output.getvalue().splitlines()[-1].split(" ",1)[1])
    assert response["ok"] is allowed, response
    if allowed:
        stop.assert_called_once_with(endpoint)
    else:
        stop.assert_not_called()
        assert response["error"]["kind"] == "compute_session_changed"

check([row("L4")], allowed=True)
check([row("L4")], proof=None)
check([row("L4")], proof=["L4", "active", "1000000000000"])
check([row("L4")], changed_account=True)
check([row("L4")], changed_slot=True)
for rows in ([], [row("G4")], [row("L4", "RTX PRO 6000")], [row("RTX_PRO_6000")],
             [row("A100")], [row("unknown")], [row("L4"), row("L4")]):
    check(rows)
print("offline checks passed")
`;
  const helper = path.join(__dirname, '..', 'scripts', 'stelaxis_account_helper.py');
  const result = spawnSync(process.platform === 'win32' ? 'python.exe' : 'python3', ['-I','-B','-S','-',helper],
    { input:fixture, timeout:10_000, encoding:'utf8', windowsHide:true });
  expect(result.status, result.stderr || result.error?.message).toBe(0);
  expect(result.stdout).toContain('offline checks passed');
});
