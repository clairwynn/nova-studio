#!/usr/bin/env python3
"""Stelaxis native Colab account & API helper (runs in google-colab-cli's Python env).

Manages the active `google-colab-cli / oauth_token` keyring slot and Stelaxis's
completely independent multi-account vault (`stelaxis / account:<id>` + `pending-add`).
Google OAuth tokens NEVER leave this process.
Contract: exactly one line `__STELAXIS_RESULT__ <json>` per request on stdout.
"""

import base64
import concurrent.futures
import datetime
import json
import math
import os
import re
import sys
import threading
import time
import urllib.parse

COLAB_SERVICE = "google-colab-cli"
COLAB_USER = "oauth_token"
VAULT_SERVICE = "stelaxis"
PENDING_USER = "pending-add"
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
_SERVE_INPUT = None
_PROTO_OUT = sys.stdout


class Fail(Exception):
    def __init__(self, kind, detail="", field=None):
        super().__init__(kind)
        self.kind, self.detail, self.field = kind, detail, field


def emit(obj):
    _PROTO_OUT.write(MARKER + json.dumps(obj) + "\n")
    _PROTO_OUT.flush()


def _read_op_input(max_bytes):
    return _SERVE_INPUT[:max_bytes] if _SERVE_INPUT is not None else sys.stdin.buffer.read(max_bytes)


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
    return kr_get(VAULT_SERVICE, PENDING_USER)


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


def _save_slot(user, raw):
    token_json, email = inspect_token(raw)
    kr_set_verified(VAULT_SERVICE, user, token_json)
    if token_json != raw:
        kr_set_verified(COLAB_SERVICE, COLAB_USER, token_json)
    return email


def _per_account(args, usage, fn):
    if not args:
        raise Fail("invalid_input", usage, field="account")
    slot_raw = read_slot()

    def run_one(account_id):
        try:
            item = fn(account_id, slot_raw)
            item["ok"] = True
        except Fail as exc:
            item = {"ok": False, "error": {"kind": exc.kind, "detail": exc.detail}}
        except Exception as exc:
            item = {"ok": False, "error": {"kind": "other", "detail": type(exc).__name__}}
        item["id"] = account_id
        return item

    unique = list(dict.fromkeys(args))
    if len(unique) == 1:
        by_id = {unique[0]: run_one(unique[0])}
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(len(unique), 8)) as pool:
            by_id = dict(zip(unique, pool.map(run_one, unique)))
    return {"accounts": [by_id[a] for a in args]}


def credential_for(account_id, slot_raw):
    user = account_user(account_id)
    saved = read_account(account_id)
    use_slot = bool(slot_raw and saved and (saved == slot_raw or same_identity(saved, slot_raw)))
    source = slot_raw if use_slot else saved
    if not source:
        raise Fail("account_not_found", "no saved credential", field="account")
    creds, token_json = refreshed(source)
    if token_json != source:
        if use_slot and same_identity(read_slot(), source):
            kr_set_verified(COLAB_SERVICE, COLAB_USER, token_json)
        if same_identity(read_account(account_id), source):
            kr_set_verified(VAULT_SERVICE, user, token_json)
    return creds


def colab_client(creds):
    try:
        os.environ.setdefault("COLAB_CLI_REQUEST_TIMEOUT", "20")
        from colab_cli.client import Client, Prod  # noqa: PLC0415
        from google.auth.transport.requests import AuthorizedSession  # noqa: PLC0415
        session = AuthorizedSession(creds)
        return Client(Prod(), session), session
    except Exception as exc:
        raise Fail("unsupported_cli_version", "colab_cli.client unavailable (%s)" % type(exc).__name__)


def _status_of(exc):
    return getattr(getattr(exc, "response", None), "status_code", None) or getattr(exc, "status_code", None)


def _name(value):
    for attr in ("name", "value"):
        v = getattr(value, attr, None)
        if isinstance(v, str):
            return v
    return str(value)


def _proxy_host(assignment):
    try:
        host = urllib.parse.urlsplit(assignment.runtime_proxy_info.url).hostname
    except Exception:
        return None
    return host if isinstance(host, str) else None


def op_status(args):
    raw = read_slot()
    matched = match_known(raw, args)
    result = {
        "has_token": bool(raw),
        "email": None,
        "matches": matched,
        "pending_add": pending_backup() is not None,
        "legacy_token": os.path.exists(LEGACY_TOKEN_PATH),
    }
    if raw:
        try:
            token_json, result["email"] = inspect_token(raw, timeout_s=6)
            if token_json != raw:
                try:
                    kr_set_verified(COLAB_SERVICE, COLAB_USER, token_json)
                    if matched:
                        kr_set_verified(VAULT_SERVICE, account_user(matched), token_json)
                except Fail:
                    pass
        except Fail as exc:
            result["email_error"] = exc.kind
            result["email_error_detail"] = exc.detail
    return result


def op_list(args):
    return {"accounts": [{"id": a, "stored": read_account(a) is not None} for a in args]}


def op_adopt(args):
    if len(args) != 1:
        raise Fail("invalid_input", "adopt <id>", field="account")
    user = account_user(args[0])
    raw = read_slot()
    if not raw:
        raise Fail("auth_required", "the CLI has no credential")
    return {"email": _save_slot(user, raw)}


def op_use(args):
    if not args:
        raise Fail("invalid_input", "use <id> [known...]", field="account")
    target_id, known = args[0], args[1:]
    target_user = account_user(target_id)
    if pending_backup() is not None:
        raise Fail("add_in_progress", "an add-account flow is pending")
    target_raw = read_account(target_id)
    if not target_raw:
        raise Fail("account_not_found", "no saved credential", field="account")
    original = read_slot()
    current_id = match_known(original, known) if original else None
    if original and current_id is None:
        raise Fail("active_account_not_adopted", "save the current credential first")
    if current_id == target_id:
        token_json, email = inspect_token(original)
        kr_set_verified(VAULT_SERVICE, target_user, token_json)
        if token_json != original:
            kr_set_verified(COLAB_SERVICE, COLAB_USER, token_json)
        return {"email": email}
    token_json, email = inspect_token(target_raw)
    if token_json != target_raw:
        kr_set_verified(VAULT_SERVICE, target_user, token_json)
    if original and current_id:
        kr_set_verified(VAULT_SERVICE, account_user(current_id), original)
    try:
        kr_set_verified(COLAB_SERVICE, COLAB_USER, token_json)
    except BaseException:
        if original:
            kr_set(COLAB_SERVICE, COLAB_USER, original)
        raise
    return {"email": email}


def op_remove(args):
    if not args:
        raise Fail("invalid_input", "remove <id> [known...]", field="account")
    user = account_user(args[0])
    raw, saved = read_slot(), read_account(args[0])
    if raw and saved and (raw == saved or same_identity(raw, saved)):
        if match_known(raw, [k for k in args[1:] if k != args[0]]) is None:
            raise Fail("invalid_input", "cannot remove the active account", field="account")
    kr_delete(VAULT_SERVICE, user)
    return {}


def _unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate usage field")
        result[key] = value
    return result


def _usage_number(value):
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValueError("invalid usage field")
    number = float(value)
    if not math.isfinite(number) or number < 0:
        raise ValueError("invalid usage amount")
    return number


def _parse_usage(text):
    info = json.loads(text, object_pairs_hook=_unique_fields)
    if not isinstance(info, dict) or info.get("error") is not None or info.get("stale", False) is not False:
        raise ValueError("usage response is not a dict")
    raw_balance = info.get("currentBalance")
    if raw_balance is None:
        raw_balance = info.get("paidComputeUnitsBalance")
    balance = _usage_number(raw_balance)
    rate = _usage_number(info.get("consumptionRateHourly"))
    count = _usage_number(info.get("assignmentsCount"))
    if count is not None and not count.is_integer():
        raise ValueError("invalid assignment count")
    return {
        "balance": balance,
        "stale": balance is None,
        "rate": rate,
        "assignments": int(count) if count is not None else None,
    }


def _usage_of(account_id, slot_raw):
    creds = credential_for(account_id, slot_raw)
    from google.auth.transport.requests import AuthorizedSession  # noqa: PLC0415

    try:
        with AuthorizedSession(creds) as sess:
            response = sess.get(
                CCU_INFO_URL,
                headers={"Accept": "application/json", "X-Colab-Client-Agent": "colab-cli"},
                params={"authuser": "0"},
                timeout=15,
            )
    except Exception as exc:
        raise Fail("http", "usage request failed (%s)" % type(exc).__name__)
    if response.status_code != 200:
        raise Fail("http", "usage request returned HTTP %d" % response.status_code)
    text = response.text[len(XSSI_PREFIX):] if response.text.startswith(XSSI_PREFIX) else response.text
    try:
        return _parse_usage(text)
    except Exception:
        raise Fail("parse", "unexpected usage response")


def op_usage(args):
    return _per_account(args, "usage <id>...", _usage_of)


def _assignments_of(account_id, slot_raw):
    client, session = colab_client(credential_for(account_id, slot_raw))
    try:
        try:
            listed = client.list_assignments()
        except Exception as exc:
            status = _status_of(exc)
            if status is not None:
                raise Fail("http", "listing runtimes returned HTTP %s" % status)
            if type(exc).__name__ in ("ValidationError", "AttributeError", "TypeError"):
                raise Fail("unsupported_cli_version", "unexpected assignment shape (%s)" % type(exc).__name__)
            raise Fail("http", "listing runtimes failed (%s)" % type(exc).__name__)
        try:
            return {"assignments": [{
                "endpoint": str(a.endpoint),
                "accelerator": _name(a.accelerator),
                "variant": _name(a.variant),
                "shape": _name(a.machine_shape),
                "proxy_host": _proxy_host(a),
            } for a in listed]}
        except Exception as exc:
            raise Fail("unsupported_cli_version", "unexpected assignment shape (%s)" % type(exc).__name__)
    finally:
        try:
            session.close()
        except Exception:
            pass


def op_assignments(args):
    return _per_account(args, "assignments <id>...", _assignments_of)


def op_unassign(args):
    if len(args) != 2:
        raise Fail("invalid_input", "unassign <id> <endpoint>", field="endpoint")
    account_id, endpoint = args
    if not ENDPOINT_RE.match(endpoint):
        raise Fail("invalid_input", "invalid endpoint", field="endpoint")
    client, session = colab_client(credential_for(account_id, read_slot()))
    try:
        unassign = getattr(client, "unassign", None)
        if unassign is None:
            raise Fail("unsupported_cli_version", "Client.unassign missing")
        try:
            unassign(endpoint)
        except Exception as exc:
            status = _status_of(exc)
            if status == 404:
                raise Fail("session_gone", "runtime not found")
            if status is not None:
                raise Fail("http", "unassign returned HTTP %s" % status)
            raise Fail("http", "unassign failed (%s)" % type(exc).__name__)
        return {"endpoint": endpoint}
    finally:
        try:
            session.close()
        except Exception:
            pass


def _confirmed_hardware(assignment):
    accelerator = getattr(assignment, "accelerator", None)
    variant = getattr(assignment, "variant", None)
    parts = re.findall(r"[A-Z0-9]+", ("%s %s" % (_name(accelerator), _name(variant))).upper())
    tokens = set(parts)
    joined = "".join(parts)
    if "G4" in tokens or "RTXPRO6000" in joined:
        return None
    tiers = tokens & {"T4", "L4", "A100", "H100", "V5E1", "V6E1", "CPU"}
    if accelerator is not None and _name(accelerator).upper() == "NONE" and not tiers:
        return "CPU"
    return next(iter(tiers)) if len(tiers) == 1 else None


def op_unassign_confirmed(args):
    if len(args) != 5:
        raise Fail("invalid_input", "unassign-confirmed requires an account, endpoint, hardware, active account and deadline")
    account_id, endpoint, hardware, active_id, raw_deadline = args
    if (not ID_RE.fullmatch(account_id) or not ID_RE.fullmatch(active_id) or
            not ENDPOINT_RE.fullmatch(endpoint) or hardware not in {"T4", "L4", "A100", "H100", "V5E1", "V6E1", "CPU"} or
            not re.fullmatch(r"[0-9]{10,16}", raw_deadline)):
        raise Fail("compute_session_changed", "approved runtime could not be confirmed")
    deadline_ms = int(raw_deadline)

    def verify_slot():
        slot = read_slot()
        if match_known(slot, [active_id]) != active_id or time.time() * 1000 >= deadline_ms:
            raise Fail("compute_session_changed", "approved runtime could not be confirmed")
        return slot

    approved = read_account(account_id)
    if not approved:
        raise Fail("compute_session_changed", "approved runtime could not be confirmed")
    client, session = colab_client(credential_for(account_id, verify_slot()))
    try:
        try:
            listed = client.list_assignments()
            matches = [item for item in listed
                       if getattr(item, "endpoint", None) is not None and str(item.endpoint) == endpoint]
        except Exception:
            raise Fail("compute_session_changed", "approved runtime could not be confirmed")
        if len(matches) != 1 or _confirmed_hardware(matches[0]) != hardware:
            raise Fail("compute_session_changed", "approved runtime could not be confirmed")
        unassign = getattr(client, "unassign", None)
        if not callable(unassign):
            raise Fail("compute_session_changed", "approved runtime could not be confirmed")
        saved = read_account(account_id)
        if not saved or (saved != approved and not same_identity(saved, approved)):
            raise Fail("compute_session_changed", "approved runtime could not be confirmed")
        verify_slot()
        try:
            unassign(endpoint)
        except Exception as exc:
            if _status_of(exc) == 404:
                raise Fail("compute_session_changed", "approved runtime could not be confirmed")
            raise Fail("http", "confirmed release result is unknown")
        return {"endpoint": endpoint}
    finally:
        try:
            session.close()
        except Exception:
            pass



def _replace_all(text, needles):
    for needle in needles:
        text = text.replace(needle, "***")
    return text


def _redact_json(value, needles):
    if isinstance(value, str):
        return _replace_all(value, needles)
    if isinstance(value, list):
        return [_redact_json(v, needles) for v in value]
    if isinstance(value, dict):
        return {k: _redact_json(v, needles) for k, v in value.items()}
    return value


def op_history_redact(args):
    if len(args) != 1 or not SESSION_RE.match(args[0]):
        raise Fail("invalid_input", "history-redact <session>", field="session")
    try:
        raw_parsed = json.loads(_read_op_input(1 << 20).decode("utf-8") or "[]")
    except (UnicodeDecodeError, ValueError):
        raise Fail("invalid_input", "secrets must be a JSON list of strings", field="secrets")
    secrets = raw_parsed.get("secrets") if isinstance(raw_parsed, dict) else raw_parsed
    if not isinstance(secrets, list) or not all(isinstance(s, str) for s in secrets):
        raise Fail("invalid_input", "secrets must be a JSON list of strings", field="secrets")
    decoded = set()
    for s in secrets:
        if len(s) >= MIN_REDACT_LEN:
            r = repr(s)[1:-1]
            decoded.update((s, r, json.dumps(s)[1:-1], json.dumps(r)[1:-1]))
    escaped = sorted(decoded | {json.dumps(s)[1:-1] for s in decoded}, key=len, reverse=True)
    decoded = sorted(decoded, key=len, reverse=True)
    path = os.path.join(os.path.expanduser(CLI_HISTORY_DIR), args[0] + ".jsonl")
    try:
        with open(path, "rb") as fh:
            lines = fh.read().split(b"\n")
    except FileNotFoundError:
        return {"present": False, "redacted_lines": 0}
    except OSError as exc:
        raise Fail("io", "cannot read CLI history (%s)" % type(exc).__name__)
    changed = 0
    for i, line in enumerate(lines):
        if not line.strip():
            continue
        text = line.decode("utf-8", "surrogateescape")
        try:
            event = json.loads(text)
            redacted = _redact_json(event, decoded)
            new = json.dumps(redacted) if redacted != event else text
        except ValueError:
            new = _replace_all(text, escaped)
        if new != text:
            lines[i] = new.encode("utf-8", "surrogateescape")
            changed += 1
    if changed:
        tmp = os.path.join(os.path.dirname(path), ".%s.stelaxis.%d" % (os.path.basename(path), os.getpid()))
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "wb") as fh:
                fh.write(b"\n".join(lines))
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
        except OSError as exc:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise Fail("io", "cannot rewrite CLI history (%s)" % type(exc).__name__)
    return {"present": True, "redacted_lines": changed}


def _created_epoch(name, endpoint):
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


def op_cli_sessions(args):
    wanted = {e for e in args if ENDPOINT_RE.match(e)}
    match_all = len(args) == 0
    state_paths = [os.path.expanduser(CLI_STATE_PATH)]
    xdg_data = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    accounts_dir = os.path.join(xdg_data, "stelaxis", "accounts")
    try:
        if os.path.isdir(accounts_dir):
            for entry in sorted(os.listdir(accounts_dir)):
                p = os.path.join(accounts_dir, entry, "sessions.json")
                if os.path.isfile(p):
                    state_paths.append(p)
    except OSError:
        pass
    sessions = []
    seen_eps = set()
    for state_path in state_paths:
        try:
            with open(state_path, encoding="utf-8") as fh:
                records = json.load(fh)
        except (OSError, ValueError):
            continue
        if not isinstance(records, dict):
            continue
        mapping = records.get("sessions") if isinstance(records.get("sessions"), dict) else records
        for name, record in mapping.items():
            endpoint = record.get("endpoint") if isinstance(record, dict) else None
            if not isinstance(endpoint, str) or not name or "/" in name or "\0" in name:
                continue
            if not match_all and endpoint not in wanted:
                continue
            if endpoint in seen_eps:
                continue
            seen_eps.add(endpoint)
            item = {"endpoint": endpoint, "name": name}
            created = _created_epoch(name, endpoint)
            if created is not None:
                item["created_epoch"] = created
                item["created_at"] = datetime.datetime.fromtimestamp(created, tz=datetime.timezone.utc).isoformat()
            sessions.append(item)
    return {"sessions": sessions}


def op_clear_legacy(_args):
    removed = False
    try:
        if os.path.exists(LEGACY_TOKEN_PATH):
            os.remove(LEGACY_TOKEN_PATH)
            removed = True
    except OSError as exc:
        raise Fail("io", "cannot remove legacy token (%s)" % type(exc).__name__)
    return {"removed": removed}


def op_begin_add(args):
    force_replace = False
    known = list(args)
    if known and known[0] == "--force":
        force_replace = True
        known = known[1:]
    if pending_backup() is not None:
        raise Fail("add_in_progress", "an add-account flow is already pending")
    if os.path.exists(LEGACY_TOKEN_PATH):
        raise Fail("legacy_token_present", "~/.config/colab-cli/token.json exists")
    original = read_slot()
    if original:
        current_id = match_known(original, known)
        if current_id is None and not force_replace:
            raise Fail("active_account_not_adopted", "save the current credential first")
        if current_id is not None:
            kr_set_verified(VAULT_SERVICE, account_user(current_id), original)
        kr_set_verified(VAULT_SERVICE, PENDING_USER, original)
    else:
        kr_set_verified(VAULT_SERVICE, PENDING_USER, NO_TOKEN_SENTINEL)
    kr_delete(COLAB_SERVICE, COLAB_USER)
    if read_slot() is not None:
        kr_delete(VAULT_SERVICE, PENDING_USER)
        raise Fail("keyring_unavailable", "could not clear the CLI credential")
    return {"had_token": bool(original)}


def op_finish_add(args):
    if len(args) != 1:
        raise Fail("invalid_input", "finish-add <id>", field="account")
    user = account_user(args[0])
    if pending_backup() is None:
        raise Fail("invalid_input", "no add-account flow is pending", field="state")
    raw = read_slot()
    if not raw:
        raise Fail("login_cancelled", "login did not create a credential")
    email = _save_slot(user, raw)
    kr_delete(VAULT_SERVICE, PENDING_USER)
    return {"email": email}


def op_rollback_add(_args):
    backup = pending_backup()
    if backup is None:
        return {"restored": False}
    if backup == NO_TOKEN_SENTINEL:
        kr_delete(COLAB_SERVICE, COLAB_USER)
        if read_slot() is not None:
            raise Fail("keyring_unavailable", "could not clear the CLI credential")
    else:
        kr_set_verified(COLAB_SERVICE, COLAB_USER, backup)
    kr_delete(VAULT_SERVICE, PENDING_USER)
    return {"restored": True}


def run_oauth_login():
    """Standalone auth-only OAuth2 flow (never depends on `colab usage` / ccu-info)."""
    try:
        from importlib import resources  # noqa: PLC0415
        from colab_cli import auth as colab_auth  # noqa: PLC0415
        from google_auth_oauthlib.flow import InstalledAppFlow  # noqa: PLC0415

        custom_cfg = os.path.expanduser("~/.colab-cli-oauth-config.json")
        if os.path.isfile(custom_cfg):
            with open(custom_cfg, encoding="utf-8") as fh:
                client_config = json.load(fh)
        else:
            cfg_file = resources.files("colab_cli").joinpath("oauth_config.json")
            client_config = json.loads(cfg_file.read_text(encoding="utf-8"))

        scopes = list(getattr(colab_auth, "PUBLIC_SCOPES", []))
        redirect_uri = getattr(
            colab_auth,
            "REMOTE_REDIRECT_URI",
            "https://sdk.cloud.google.com/applicationdefaultauthcode.html",
        )
        flow = InstalledAppFlow.from_client_config(client_config, scopes)
        flow.redirect_uri = redirect_uri
        auth_url, _ = flow.authorization_url(prompt="consent", token_usage="remote")

        _PROTO_OUT.write("__STELAXIS_AUTH_URL__ " + auth_url + "\n")
        _PROTO_OUT.flush()

        code = sys.stdin.readline().strip()
        if not code:
            raise Fail("login_cancelled", "未收到 Google 授权码")

        flow.oauth2session.scope = None
        try:
            token = flow.fetch_token(code=code)
        except Exception as exc:
            if _is_network_exception(exc):
                raise Fail("network_error", "交换 OAuth 授权码时无法连接 Google，请检查代理 (%s)" % type(exc).__name__)
            raise Fail("login_verification_failed", "Google 授权码无效或已过期 (%s)" % type(exc).__name__)
        flow.oauth2session.scope = token.get("scope")
        kr_set_verified(COLAB_SERVICE, COLAB_USER, flow.credentials.to_json())
        emit({"ok": True})
        return 0
    except Fail as exc:
        emit({"ok": False, "error": {"kind": exc.kind, "detail": exc.detail}})
        return 1
    except Exception as exc:
        emit({"ok": False, "error": {"kind": "other", "detail": "%s: %s" % (type(exc).__name__, str(exc)[:180])}})
        return 1


OPS = {
    "status": op_status,
    "list": op_list,
    "adopt": op_adopt,
    "use": op_use,
    "remove": op_remove,
    "usage": op_usage,
    "assignments": op_assignments,
    "unassign": op_unassign,
    "unassign-confirmed": op_unassign_confirmed,
    "history-redact": op_history_redact,
    "cli-sessions": op_cli_sessions,
    "clear-legacy": op_clear_legacy,
    "begin-add": op_begin_add,
    "finish-add": op_finish_add,
    "rollback-add": op_rollback_add,
}


def _dispatch(op, args, payload=None):
    global _SERVE_INPUT
    handler = OPS.get(op)
    _SERVE_INPUT = payload
    try:
        if handler is None:
            raise Fail("invalid_input", "unknown operation", field="op")
        result = handler(list(args))
        result["ok"] = True
        emit(result)
    except Fail as exc:
        error = {"kind": exc.kind, "detail": exc.detail}
        if exc.field:
            error["field"] = exc.field
        emit({"ok": False, "error": error})
    except Exception as exc:
        emit({"ok": False, "error": {"kind": "other", "detail": type(exc).__name__}})
    finally:
        _SERVE_INPUT = None


def serve_loop():
    # Redirect stray library prints away from the JSON-RPC protocol stdout stream
    sys.stdout = sys.stderr
    while True:
        raw = sys.stdin.buffer.readline()
        if not raw:
            return 0
        try:
            req = json.loads(raw.decode("utf-8"))
            if not isinstance(req, dict):
                raise ValueError("request must be an object")
            op, args = req.get("op", ""), req.get("args", [])
            if not isinstance(op, str) or not isinstance(args, list) or not all(isinstance(a, str) for a in args):
                raise ValueError("invalid op or args")
            inp = req.get("input_b64")
            payload = base64.b64decode(inp) if inp else b""
        except Exception as exc:
            emit({"ok": False, "error": {"kind": "invalid_input", "detail": type(exc).__name__}})
            continue
        _dispatch(op, args, payload)


def main(argv):
    op = argv[0] if argv else ""
    if op == "serve":
        return serve_loop()
    if op == "oauth-login":
        return run_oauth_login()
    _dispatch(op, argv[1:], None)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
