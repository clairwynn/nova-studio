"""Use dictionaries as the entire credential vault; no keyring or remote calls."""

import pathlib
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(sys.argv[1])))
import stelaxis_account_ops as ops

vault = {}
def key(service, user):
    return (service, user)
def get(service, user):
    return vault.get(key(service, user))
def put(service, user, value):
    vault[key(service, user)] = value
def remove(service, user):
    vault.pop(key(service, user), None)

ops.kr_get = get
ops.kr_set = put
ops.kr_set_verified = put
ops.kr_delete = remove
ops.read_slot = lambda: get(ops.COLAB_SERVICE, ops.COLAB_USER)
ops.read_account = lambda account: get(ops.VAULT_SERVICE, ops.account_user(account))
ops.pending_backup = lambda: get(ops.VAULT_SERVICE, ops.PENDING_USER)
ops.inspect_token = lambda raw: (raw, "fixture@example.invalid")
ops.same_identity = lambda left, right: left == right
ops.match_known = lambda raw, known: None
empty = tempfile.TemporaryDirectory(prefix="stelaxis-vault-fixture-")
ops.LEGACY_TOKEN_PATH = str(pathlib.Path(empty.name) / "absent")
assert ops.VAULT_SERVICE != "stelaxis"

def fresh():
    vault.clear()
    put(ops.COLAB_SERVICE, ops.COLAB_USER, "original-slot-fixture")
    put(ops.VAULT_SERVICE, ops.PENDING_USER, "original-slot-fixture")
    ops.stage_login("candidate-fixture")
    put(ops.VAULT_SERVICE, ops.account_user("existing"), "original-vault-fixture")

fresh()
assert ops.op_finish_add(["new-id"])["email"] == "fixture@example.invalid"
assert ops.read_slot() == "original-slot-fixture"
assert ops.pending_backup() == "original-slot-fixture"
assert ops.op_rollback_add([])["removed_account_id"] == "new-id"
assert ops.read_slot() == "original-slot-fixture"
assert ops.read_account("new-id") is None
assert ops.read_account("existing") == "original-vault-fixture"

fresh()
ops.op_finish_add(["new-id"])
assert ops.op_commit_add(["new-id", "existing"])["committed"]
assert ops.read_slot() == "candidate-fixture"
assert ops.read_account("existing") == "candidate-fixture"
assert ops.read_account("new-id") is None
assert ops.pending_backup() is None

fresh()
ops.op_finish_add(["new-id"])
put(ops.COLAB_SERVICE,ops.COLAB_USER,"unrelated-new-selection")
try:
    ops.op_commit_add(["new-id","existing"])
    raise AssertionError("changed CLI identity was accepted")
except ops.Fail as exc:
    assert exc.kind == "auth_required"
ops.op_rollback_add([])
assert ops.read_slot() == "unrelated-new-selection"
assert ops.read_account("existing") == "original-vault-fixture"

fresh()
put("stelaxis", ops.PENDING_USER, "another-install")
before = vault.copy()
for action in (ops.op_begin_add, ops.op_status, ops.op_rollback_add):
    try:
        action([])
        raise AssertionError("a different installation is still signing in")
    except ops.Fail as exc:
        assert exc.kind == "add_in_progress"
    assert vault == before

vault.clear()
put(ops.COLAB_SERVICE,ops.COLAB_USER,"unowned-slot")
before = vault.copy()
ops.inspect_token = lambda *a, **k: (_ for _ in ()).throw(AssertionError("unowned slot was inspected"))
assert ops.op_status([])["matches"] is None
assert vault == before
assert ops.op_begin_add(["--force"])["had_token"]
assert ops.read_slot() == "unowned-slot"
ops.stage_login("test-login")
assert ops.op_rollback_add([])["restored"]
assert vault == before

for target in ("existing", "next"):
    for conflict in ("changed", "pending"):
        vault.clear()
        put(ops.COLAB_SERVICE, ops.COLAB_USER, "original")
        put(ops.VAULT_SERVICE, ops.account_user("existing"), "original")
        put(ops.VAULT_SERVICE, ops.account_user("next"), "next")
        ops.match_known = lambda raw,known: "existing"
        def interfere(raw):
            if conflict == "changed":
                put(ops.COLAB_SERVICE,ops.COLAB_USER,"third")
            else:
                put("stelaxis", ops.PENDING_USER, "other-version")
            return (raw+"-refreshed", "fixture@example.invalid")
        ops.inspect_token = interfere
        try:
            ops.op_use([target, "existing", "next"])
            raise AssertionError("changed selection was overwritten")
        except ops.Fail as exc:
            assert exc.kind == ("auth_required" if conflict == "changed" else "add_in_progress")
        assert ops.read_slot() == ("third" if conflict == "changed" else "original")
        assert ops.read_account(target) == ("original" if target == "existing" else "next")
vault.pop(key("stelaxis", ops.PENDING_USER),None)
ops.inspect_token = lambda raw: (raw, "fixture@example.invalid")
def partial_write(service,user,value):
    if service != ops.COLAB_SERVICE:
        return put(service,user,value)
    put(service,user,"third")
    raise ops.Fail("keyring_unavailable", "fixture")
ops.kr_set_verified = partial_write
put(ops.COLAB_SERVICE,ops.COLAB_USER,"original")
try:
    ops.op_use(["next","existing","next"])
    raise AssertionError("failure was ignored")
except ops.Fail:
    pass
assert ops.read_slot()=="third"
empty.cleanup()
print("synthetic OAuth stage, rollback and commit passed")
