"""Stelaxis account selection, session records and pending-login state."""

import datetime
import json
import os

from stelaxis_account_vault import (
    cli_session_created, CLI_STATE_PATH, COLAB_SERVICE, COLAB_USER, ENDPOINT_RE, Fail,
    LEGACY_TOKEN_PATH, NO_TOKEN_SENTINEL, PENDING_LOGIN, PENDING_USER, VAULT_SERVICE, account_user,
    inspect_token, kr_delete, kr_get, kr_set, kr_set_verified, match_known, pending_backup,
    read_account, read_slot, same_identity,
)


def require_idle_legacy():
    if kr_get("stelaxis", PENDING_USER) is not None:
        raise Fail("add_in_progress", "其他版本正在登录，请先在原窗口完成或取消登录")


def require_slot(original):
    require_idle_legacy()
    if (read_slot() or NO_TOKEN_SENTINEL) != (original or NO_TOKEN_SENTINEL):
        raise Fail("auth_required", "当前登录已变化，请重新核对")


def stage_login(raw):
    require_idle_legacy()
    if pending_backup() is None:
        raise Fail("invalid_input", "登录已取消")
    kr_set_verified(VAULT_SERVICE, PENDING_LOGIN, raw)


def _save_slot(user, raw):
    token_json, email = inspect_token(raw)
    kr_set_verified(VAULT_SERVICE, user, token_json)
    return email


def op_status(args):
    require_idle_legacy()
    raw = read_slot()
    matched = match_known(raw, args)
    result = {
        "has_token": bool(raw),
        "email": None,
        "matches": matched,
        "pending_add": pending_backup() is not None,
        "legacy_token": os.path.exists(LEGACY_TOKEN_PATH),
    }
    if raw and matched:
        try:
            token_json, result["email"] = inspect_token(raw, timeout_s=6)
            if token_json != raw:
                try:
                    if read_slot() == raw:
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
    require_idle_legacy()
    if len(args) != 1:
        raise Fail("invalid_input", "adopt <id>", field="account")
    user = account_user(args[0])
    raw = read_slot()
    if not raw:
        raise Fail("auth_required", "the CLI has no credential")
    return {"email": _save_slot(user, raw)}


def op_use(args):
    require_idle_legacy()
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
    token_json, email = inspect_token(original if current_id == target_id else target_raw)
    require_slot(original)
    if pending_backup() is not None or read_account(target_id) != target_raw:
        raise Fail("auth_required", "已保存的账号或登录流程发生变化")
    if token_json != target_raw:
        kr_set_verified(VAULT_SERVICE, target_user, token_json)
    if original and current_id and current_id != target_id:
        kr_set_verified(VAULT_SERVICE, account_user(current_id), original)
    require_slot(original)
    try:
        if token_json != original:
            kr_set_verified(COLAB_SERVICE, COLAB_USER, token_json)
    except BaseException:
        require_idle_legacy()
        if read_slot() == token_json:
            if original:
                kr_set(COLAB_SERVICE, COLAB_USER, original)
            else:
                kr_delete(COLAB_SERVICE, COLAB_USER)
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


def op_cli_sessions(args):
    wanted = {e for e in args if ENDPOINT_RE.match(e)}
    match_all = len(args) == 0
    state_paths = [os.path.expanduser(CLI_STATE_PATH)]
    xdg_data = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    accounts_dir = os.path.join(xdg_data, VAULT_SERVICE, "accounts")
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
            created = cli_session_created(name, endpoint)
            if created is not None:
                item["created_epoch"] = created
                item["created_at"] = datetime.datetime.fromtimestamp(created, tz=datetime.timezone.utc).isoformat()
            sessions.append(item)
    return {"sessions": sessions}


def op_clear_legacy(_args):
    require_idle_legacy()
    removed = False
    try:
        if os.path.exists(LEGACY_TOKEN_PATH):
            os.remove(LEGACY_TOKEN_PATH)
            removed = True
    except OSError as exc:
        raise Fail("io", "cannot remove legacy token (%s)" % type(exc).__name__)
    return {"removed": removed}


def op_begin_add(args):
    require_idle_legacy()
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
    if kr_get(VAULT_SERVICE, PENDING_LOGIN) is not None:
        kr_delete(VAULT_SERVICE, PENDING_LOGIN)
    if kr_get(VAULT_SERVICE, PENDING_CANDIDATE_USER) is not None:
        kr_delete(VAULT_SERVICE, PENDING_CANDIDATE_USER)
    if original:
        current_id = match_known(original, known)
        if current_id is None and not force_replace:
            raise Fail("active_account_not_adopted", "save the current credential first")
        if current_id is not None:
            kr_set_verified(VAULT_SERVICE, account_user(current_id), original)
        kr_set_verified(VAULT_SERVICE, PENDING_USER, original)
    else:
        kr_set_verified(VAULT_SERVICE, PENDING_USER, NO_TOKEN_SENTINEL)
    return {"had_token": bool(original)}


PENDING_CANDIDATE_USER = "pending-add-candidate"


def op_finish_add(args):
    require_idle_legacy()
    if len(args) != 1:
        raise Fail("invalid_input", "finish-add <id>", field="account")
    user = account_user(args[0])
    if pending_backup() is None or read_account(args[0]) is not None:
        raise Fail("invalid_input", "no valid pending add candidate", field="state")
    raw = kr_get(VAULT_SERVICE, PENDING_LOGIN)
    if not raw:
        raise Fail("login_cancelled", "login did not create a credential")
    kr_set_verified(VAULT_SERVICE, PENDING_CANDIDATE_USER, args[0])
    return {"email": _save_slot(user, raw)}


def op_commit_add(args):
    require_idle_legacy()
    if len(args) != 2 or pending_backup() is None:
        raise Fail("invalid_input", "commit-add <candidate> <account>", field="state")
    candidate, target = args
    candidate_user, target_user = account_user(candidate), account_user(target)
    staged_id = kr_get(VAULT_SERVICE, PENDING_CANDIDATE_USER)
    raw = read_account(candidate)
    if staged_id != candidate or not raw or not same_identity(raw, kr_get(VAULT_SERVICE, PENDING_LOGIN)):
        raise Fail("auth_required", "pending login identity changed")
    original = pending_backup()
    require_slot(original)
    previous = read_account(target)
    if candidate != target and previous is None:
        raise Fail("account_not_found", "original account not found", field="account")
    try:
        if candidate != target:
            kr_set_verified(VAULT_SERVICE, target_user, raw)
        require_slot(original)
        kr_set_verified(COLAB_SERVICE, COLAB_USER, raw)
        kr_delete(VAULT_SERVICE, PENDING_USER)
    except BaseException:
        if previous and candidate != target:
            kr_set_verified(VAULT_SERVICE, target_user, previous)
        raise
    try:
        if candidate != target:
            kr_delete(VAULT_SERVICE, candidate_user)
        kr_delete(VAULT_SERVICE, PENDING_CANDIDATE_USER)
        kr_delete(VAULT_SERVICE, PENDING_LOGIN)
    except Fail:
        pass
    return {"committed": True}


def op_rollback_add(_args):
    require_idle_legacy()
    backup = pending_backup()
    if backup is None:
        return {"restored": False}
    candidate = kr_get(VAULT_SERVICE, PENDING_CANDIDATE_USER)
    active = read_slot()
    # Login normally never touches the active CLI slot until commit. A crash
    # during that final write may only be undone while we still own its value.
    if candidate and active and active == read_account(candidate) and active != backup:
        if backup == NO_TOKEN_SENTINEL:
            kr_delete(COLAB_SERVICE, COLAB_USER)
        else:
            kr_set_verified(COLAB_SERVICE, COLAB_USER, backup)
    if candidate:
        kr_delete(VAULT_SERVICE, account_user(candidate))
        kr_delete(VAULT_SERVICE, PENDING_CANDIDATE_USER)
    kr_delete(VAULT_SERVICE, PENDING_LOGIN)
    kr_delete(VAULT_SERVICE, PENDING_USER)
    return {"restored": True, "removed_account_id": candidate}
