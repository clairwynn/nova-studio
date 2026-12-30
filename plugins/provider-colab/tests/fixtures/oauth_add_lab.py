"""Use dictionaries as the entire credential vault; no keyring or remote calls."""

import pathlib
import sys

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

def fresh():
    vault.clear()
    put(ops.COLAB_SERVICE, ops.COLAB_USER, "candidate-fixture")
    put(ops.VAULT_SERVICE, ops.PENDING_USER, "original-slot-fixture")
    put(ops.VAULT_SERVICE, ops.account_user("existing"), "original-vault-fixture")

fresh()
assert ops.op_finish_add(["new-id"])["email"] == "fixture@example.invalid"
assert ops.pending_backup() == "original-slot-fixture"
assert ops.op_rollback_add([])["removed_account_id"] == "new-id"
assert ops.read_slot() == "original-slot-fixture"
assert ops.read_account("new-id") is None
assert ops.read_account("existing") == "original-vault-fixture"

fresh()
ops.op_finish_add(["new-id"])
assert ops.op_commit_add(["new-id", "existing"])["committed"]
assert ops.read_account("existing") == "candidate-fixture"
assert ops.read_account("new-id") is None
assert ops.pending_backup() is None
print("synthetic OAuth stage, rollback and commit passed")
