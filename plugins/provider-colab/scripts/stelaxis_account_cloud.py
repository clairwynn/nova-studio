"""Stelaxis usage and compute assignment operations."""

import concurrent.futures
import json
import math
import os
import re
import time
import urllib.parse

from stelaxis_account_vault import (
    CCU_INFO_URL, COLAB_SERVICE, COLAB_USER, ENDPOINT_RE, Fail, ID_RE, VAULT_SERVICE,
    XSSI_PREFIX, account_user, kr_set_verified, match_known, read_account, read_slot,
    refreshed, same_identity,
)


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
