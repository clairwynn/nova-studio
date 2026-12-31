#!/usr/bin/env python3
"""Stelaxis native Colab account & API helper (runs in google-colab-cli's Python env).

Manages the active `google-colab-cli / oauth_token` keyring slot and Stelaxis's
independent candidate account vault. Login is staged until local confirmation.
Google OAuth tokens NEVER leave this process.
Contract: exactly one line `__STELAXIS_RESULT__ <json>` per request on stdout.
"""

import base64
import json
import os
import sys

# Both direct execution and runpy callers must resolve the bundled siblings.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    from stelaxis_account_cloud import (
        _parse_usage, op_assignments, op_unassign, op_unassign_confirmed, op_usage,
    )
    from stelaxis_account_ops import (
        op_adopt, op_begin_add, op_clear_legacy, op_cli_sessions, op_finish_add, op_commit_add, op_list,
        op_remove, op_rollback_add, op_status, op_use, stage_login,
    )
    from stelaxis_account_vault import (
        CLI_HISTORY_DIR, COLAB_SERVICE, COLAB_USER, Fail, MARKER, MIN_REDACT_LEN, SESSION_RE,
        _is_network_exception, kr_set_verified, parse_token, pending_backup, read_account,
        read_slot, same_identity,
    )
finally:
    sys.path.pop(0)


_SERVE_INPUT = None
_PROTO_OUT = sys.stdout


def emit(obj):
    _PROTO_OUT.write(MARKER + json.dumps(obj) + "\n")
    _PROTO_OUT.flush()


def _read_op_input(max_bytes):
    return _SERVE_INPUT[:max_bytes] if _SERVE_INPUT is not None else sys.stdin.buffer.read(max_bytes)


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
        stage_login(flow.credentials.to_json())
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
    "commit-add": op_commit_add,
    "rollback-add": op_rollback_add,
}


def _dispatch(op, args, payload=None):
    global _SERVE_INPUT
    handler = OPS.get(op)
    _SERVE_INPUT = payload
    try:
        if handler is None:
            raise Fail("invalid_input", "unknown operation", field="op")
        result = handler(list(args), payload) if op == "unassign" else handler(list(args))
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
