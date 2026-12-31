"""Stelaxis account storage, login identity and keyring primitives."""

import datetime
import json
import os
import re
import threading


COLAB_SERVICE = "google-colab-cli"
COLAB_USER = "oauth_token"
VAULT_SERVICE = "stelaxis-candidate31"
PENDING_USER = "pending-add"
PENDING_LOGIN = "pending-candidate-login"
NO_TOKEN_SENTINEL = '{"stelaxis_no_token": true}'
TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo"
CCU_INFO_URL = "https://colab.research.google.com/tun/m/ccu-info"
XSSI_PREFIX = ")]}'\n"
LEGACY_TOKEN_PATH = os.path.expanduser("~/.config/colab-cli/token.json")
CLI_HISTORY_DIR = "~/.config/colab-cli/history"
CLI_STATE_PATH = "~/.config/colab-cli/sessions.json"
READ_TIMEOUT_S = 30.0
MARKER = "__STELAXIS_RESULT__ "
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
ENDPOINT_RE = re.compile(r"^[A-Za-z0-9._:-]{1,256}$")
SESSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$")
MIN_REDACT_LEN = 4

_KR_LOCK = threading.RLock()


class Fail(Exception):
    def __init__(self, kind, detail="", field=None):
        super().__init__(kind)
        self.kind, self.detail, self.field = kind, detail, field


def _is_unusable_backend(backend):
    mod = type(backend).__module__ or ""
    name = type(backend).__name__ or ""
    if mod.endswith(".fail") or mod.endswith(".null") or name in ("FailKeyring", "NullKeyring"):
        return True
    if name == "ChainerBackend":
        inner = getattr(backend, "backends", None) or []
        return not any(not _is_unusable_backend(b) for b in inner)
    return False


def _keyring():
    try:
        import keyring  # noqa: PLC0415
    except Exception as exc:
        raise Fail("keyring_unavailable", "import keyring failed (%s)" % type(exc).__name__)
    try:
        backend = keyring.get_keyring()
    except Exception as exc:
        raise Fail("keyring_unavailable", "no keyring backend (%s)" % type(exc).__name__)
    if _is_unusable_backend(backend):
        raise Fail("keyring_unavailable", "no usable keyring backend (%s)" % type(backend).__name__)
    return keyring


def _kr_call(op_name, fn):
    with _KR_LOCK:
        result, errors = [], []

        def run():
            try:
                result.append(fn())
            except BaseException as exc:
                errors.append(exc)

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        thread.join(READ_TIMEOUT_S)
        if thread.is_alive():
            raise Fail("keyring_unavailable", "keyring %s timed out (locked?)" % op_name)
        if errors:
            if isinstance(errors[0], Fail):
                raise errors[0]
            raise Fail("keyring_unavailable", "keyring %s failed (%s)" % (op_name, type(errors[0]).__name__))
        return result[0] if result else None


def kr_get(service, user):
    keyring = _keyring()
    return _kr_call("read", lambda: keyring.get_password(service, user))


def kr_set(service, user, value):
    keyring = _keyring()
    _kr_call("write", lambda: keyring.set_password(service, user, value))


def kr_delete(service, user):
    keyring = _keyring()
    try:
        from keyring.errors import PasswordDeleteError  # noqa: PLC0415
        ignorable = (PasswordDeleteError,)
    except Exception:
        ignorable = ()

    def _do_delete():
        try:
            keyring.delete_password(service, user)
        except ignorable:
            pass

    _kr_call("delete", _do_delete)


def kr_set_verified(service, user, value):
    with _KR_LOCK:
        kr_set(service, user, value)
        if kr_get(service, user) != value:
            raise Fail("keyring_unavailable", "keyring write could not be verified")


def account_user(account_id):
    if not ID_RE.match(account_id or ""):
        raise Fail("invalid_input", "invalid account id", field="account")
    return "account:" + account_id


def read_slot():
    return kr_get(COLAB_SERVICE, COLAB_USER)


def read_account(account_id):
    return kr_get(VAULT_SERVICE, account_user(account_id))


def pending_backup():
    if kr_get("stelaxis", PENDING_USER) is not None:
        raise Fail("add_in_progress", "其他版本正在登录，请先完成或取消登录")
    return kr_get(VAULT_SERVICE, PENDING_USER)


def cli_session_created(name, endpoint):
    if not SESSION_RE.fullmatch(name):
        return None
    path = os.path.join(os.path.expanduser(CLI_HISTORY_DIR), name + ".jsonl")
    created = None
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if '"session_created"' not in line:
                    continue
                try:
                    ev = json.loads(line)
                    if ev.get("event_type") == "session_created" and ev.get("endpoint") == endpoint:
                        created = datetime.datetime.fromisoformat(ev["timestamp"]).timestamp()
                except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
                    continue
    except OSError:
        return None
    return created


def parse_token(raw):
    try:
        value = json.loads(raw)
    except Exception:
        raise Fail("login_verification_failed", "credential is not JSON")
    if not isinstance(value, dict):
        raise Fail("login_verification_failed", "credential is not an object")
    for field in ("refresh_token", "client_id", "client_secret", "token_uri"):
        if not isinstance(value.get(field), str) or not value[field]:
            raise Fail("login_verification_failed", "credential has no %s" % field)
    return value


def same_identity(a_raw, b_raw):
    try:
        a, b = json.loads(a_raw), json.loads(b_raw)
    except Exception:
        return False
    if not isinstance(a, dict) or not isinstance(b, dict):
        return False
    rt = a.get("refresh_token")
    return isinstance(rt, str) and bool(rt) and rt == b.get("refresh_token") and a.get("client_id") == b.get("client_id")


def _timeout_session(timeout_s=12):
    import requests  # noqa: PLC0415

    class _TimeoutSession(requests.Session):
        def request(self, *args, **kwargs):
            kwargs["timeout"] = timeout_s
            return super().request(*args, **kwargs)

    return _TimeoutSession()


def _is_network_exception(exc):
    name = type(exc).__name__
    if name in (
        "TransportError",
        "ConnectionError",
        "ConnectTimeout",
        "ReadTimeout",
        "ProxyError",
        "SSLError",
        "Timeout",
        "TimeoutError",
        "RequestException",
        "MaxRetryError",
        "NewConnectionError",
    ):
        return True
    if isinstance(exc, (OSError, TimeoutError)):
        return True
    cause = getattr(exc, "__cause__", None) or getattr(exc, "__context__", None)
    return bool(cause and cause is not exc and _is_network_exception(cause))


def refreshed(raw, timeout_s=12):
    from google.oauth2.credentials import Credentials  # noqa: PLC0415

    creds = Credentials.from_authorized_user_info(parse_token(raw))
    if not creds.valid:
        from google.auth.transport.requests import Request  # noqa: PLC0415
        try:
            creds.refresh(Request(session=_timeout_session(timeout_s)))
        except Exception as exc:
            if _is_network_exception(exc):
                raise Fail("network_error", "无法连接 Google 认证服务器，请检查网络或代理 (%s)" % type(exc).__name__)
            raise Fail("auth_expired", "Google OAuth 凭据已过期或被吊销 (%s)" % type(exc).__name__)
        return creds, creds.to_json()
    return creds, raw


def inspect_token(raw, timeout_s=10):
    import requests  # noqa: PLC0415

    creds, token_json = refreshed(raw, timeout_s=timeout_s)
    if not creds.token:
        raise Fail("auth_expired", "no access token after refresh")
    try:
        response = requests.get(TOKENINFO_URL, params={"access_token": creds.token}, timeout=timeout_s)
    except Exception as exc:
        raise Fail("network_error", "无法连接 Google TokenInfo 服务 (%s)" % type(exc).__name__)
    if response.status_code in (400, 401):
        raise Fail("auth_expired", "Google OAuth 凭据校验失败 (HTTP %d)" % response.status_code)
    if response.status_code != 200:
        raise Fail("http", "tokeninfo returned HTTP %d" % response.status_code)
    try:
        email = response.json().get("email")
    except Exception:
        raise Fail("login_verification_failed", "tokeninfo returned invalid JSON")
    if not isinstance(email, str) or not email:
        raise Fail("login_verification_failed", "token has no verified email")
    return token_json, email


def match_known(raw, known):
    if not raw:
        return None
    for account_id in known:
        saved = read_account(account_id)
        if saved and (saved == raw or same_identity(saved, raw)):
            return account_id
    return None
