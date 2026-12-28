"""Exercise the bound CLI wrapper without importing Google, keyring or real Colab."""

import json
import runpy
import sys
import types


def module(name):
    result = types.ModuleType(name)
    result.__path__ = []
    sys.modules[name] = result
    return result


wrapper, mode = sys.argv[1:]
alpha = {
    "refresh_token": "SYNTHETIC_ALPHA_CREDENTIAL", "client_id": "fixture-client",
    "client_secret": "fixture-secret", "token_uri": "fixture-issuer",
}
beta = {**alpha, "refresh_token": "SYNTHETIC_BETA_CREDENTIAL"}
foreign_bearer = "SYNTHETIC_FOREIGN_BEARER"
slot = beta if mode == "wrong-slot-before" else alpha

helper = module("stelaxis_account_helper")
stored = {**alpha, "token": foreign_bearer, "expiry": "2999-01-01T00:00:00Z", "rapt_token": foreign_bearer}
helper.read_account = lambda account_id: json.dumps(stored) if account_id == "acct-alpha" else None
helper.read_slot = lambda: json.dumps(slot)
helper.pending_backup = lambda: None
helper.parse_token = lambda value: json.loads(value)
def credential_identity(raw):
    fields = json.loads(raw)
    return fields["refresh_token"], fields["client_id"]


helper.same_identity = lambda left, right: credential_identity(left) == credential_identity(right)

for package in ("google", "google.auth", "google.auth.transport", "google.oauth2", "colab_cli"):
    module(package)
transport = module("google.auth.transport.requests")
oauth_credentials = module("google.oauth2.credentials")
client_module = module("colab_cli.client")
cli = module("colab_cli.cli")


class SyntheticCredentials:
    def __init__(self, **fields):
        self.__dict__.update(fields)
        self.token = fields.get("token")

    @classmethod
    def from_authorized_user_info(cls, fields):
        assert "token" not in fields and "expiry" not in fields and "rapt_token" not in fields
        assert fields["client_secret"] == "fixture-secret"
        assert fields["token_uri"] == "fixture-issuer"
        return cls(**fields)


class SyntheticAuthorizedSession:
    def __init__(self, credential):
        self.credentials = SyntheticCredentials(**credential)

    def request(self):
        if self.credentials.token:
            return self.credentials.token
        if self.credentials.refresh_token == alpha["refresh_token"]:
            self.credentials.token = "per-request-token-derived-from-approved-refresh"
        return self.credentials.token


class SyntheticClient:
    def __init__(self, server, session):
        self.session = session
        if mode == "wrong-cached-before":
            assert self.session.request() == "per-request-token-derived-from-approved-refresh"

    def assign(self):
        if self.session.request() != "per-request-token-derived-from-approved-refresh":
            print("FAKE_WRONG_ACCOUNT_ASSIGNMENT", flush=True)
            return
        print("FAKE_ASSIGNMENT", flush=True)


transport.AuthorizedSession = SyntheticAuthorizedSession
oauth_credentials.Credentials = SyntheticCredentials
client_module.Client = SyntheticClient


def fake_new():
    global slot
    assert sys.argv == ["colab", "--config", "/fixture/state", "new", "-s", "fixture"]
    credential = beta if mode == "wrong-client" else alpha
    if mode == "wrong-cached-before":
        credential = {**alpha, "token": foreign_bearer}
    session = object() if mode == "unrecognized-session" else SyntheticAuthorizedSession(credential)
    client = client_module.Client(object(), session)
    if mode == "wrong-slot-at-assign":
        slot = beta
    if mode == "client-mutated-at-assign":
        session.credentials = SyntheticCredentials(**beta)
    if mode == "wrong-cached-at-assign":
        session.credentials.token = foreign_bearer
    client.assign()
    if mode == "second-assignment":
        client.assign()
    return 0


cli.main = fake_new
sys.argv = [wrapper, "acct-alpha", "--config", "/fixture/state", "new", "-s", "fixture"]
runpy.run_path(wrapper, run_name="__main__")

