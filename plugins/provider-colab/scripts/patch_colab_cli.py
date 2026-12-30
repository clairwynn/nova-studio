#!/usr/bin/env python3
"""Inspect, apply, or roll back local CLI patches without importing the CLI."""

import argparse
import ast
import importlib.metadata as metadata
import json
import os
from pathlib import Path
import re
import shutil
import sys
import sysconfig
import tempfile

from colab_patch_templates import PATCHES

MARKERS = re.compile(r"\b(?:NOVA|STELAXIS)-PATCH\b")
LEGACY = re.compile(r"\bNOVA-PATCH\b")
IMPACTS = {
    "wsclient_connect": "缺少保活重连与旧连接隔离，长时训练或弱网下易握手超时断连",
    "exec_bootstrap": "引导命令缺少超时与失败释放，云端卡死时可能泄漏内核连接",
    "drive_fresh_xsrf": "挂载云盘前未刷新 XSRF 令牌，授权阶段可能被 403 拒绝",
}


def find_file(relative):
    paths = sysconfig.get_paths()
    roots = dict.fromkeys((paths["purelib"], paths["platlib"], *sys.path))
    return next((Path(root, relative) for root in roots
                 if root and Path(root).name in ("site-packages", "dist-packages")
                 and Path(root, relative).is_file()), None)


def calls(tree, name):
    return [node for node in ast.walk(tree)
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == name]


def semantic(tree, name):
    if name == "wsclient_connect":
        functions = [node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)
                     and node.name == "start_channels"]
        return any(calls(fn, "wait") and (calls(fn, "run_forever") or (
                       any(isinstance(node, ast.Attribute) and node.attr == "_run_websocket" for node in ast.walk(fn))
                       and calls(tree, "run_forever")))
                   and any(isinstance(node, ast.keyword) and node.arg == "daemon"
                           and isinstance(node.value, ast.Constant) and node.value.value is True
                           for node in ast.walk(fn))
                   and any(isinstance(node, (ast.For, ast.While)) for node in ast.walk(fn)) for fn in functions)
    if name == "exec_bootstrap":
        return any(any(isinstance(kw.value, ast.Name) and kw.arg == "timeout" and kw.value.id == "timeout"
                       for kw in call.keywords)
                   for node in ast.walk(tree) if isinstance(node, ast.Try)
                   if any(calls(handler, "stop") for handler in node.handlers)
                   for stmt in node.body for call in calls(stmt, "execute_code"))
    for node in ast.walk(tree):
        if not isinstance(node, ast.Try) or not calls(node, "get"):
            continue
        for call in calls(node, "request"):
            if call.args and isinstance(call.args[0], ast.Constant) and call.args[0].value == "GET":
                if any(isinstance(value, ast.Constant) and value.value == "x-goog-colab-token"
                       for value in ast.walk(node)):
                    return True
    return False


def websocket_options(tree):
    for fn in ast.walk(tree):
        if not isinstance(fn, ast.FunctionDef) or fn.name != "_run_websocket":
            continue
        for call in calls(fn, "run_forever"):
            values = []
            seen = set()
            for kw in call.keywords:
                # Only expressions independent of _run_websocket's local variables are safe here.
                if not kw.arg or any(isinstance(n, ast.Name) and n.id not in ("self", "os", "int", "float")
                                     for n in ast.walk(kw.value)):
                    return None
                seen.add(kw.arg)
                values.append(f"{kw.arg}={ast.unparse(kw.value)}")
            if "ping_interval" not in seen:
                values.append("ping_interval=30")
            if "reconnect" not in seen:
                values.append("reconnect=5")
            return ", ".join(values)
    return None


def source_state(source, tree, name):
    if not semantic(tree, name):
        return "needs_patch"
    if LEGACY.search(source):
        return "legacy_active"
    if MARKERS.search(source) and (
        (name == "wsclient_connect" and "STELAXIS-PATCH-V4" not in source)
        or (name == "drive_fresh_xsrf" and "XSRF refresh failed:" not in source)
    ):
        return "legacy_active"
    return "active"


def pristine_backup(path, old, name):
    for suffix in (".stelaxis-orig", ".nova-orig"):
        backup = Path(str(path) + suffix)
        if backup.is_file():
            source = backup.read_text(encoding="utf-8")
            if not MARKERS.search(source) and (old in source or not semantic(ast.parse(source), name)):
                return source
    return None


def atomic_write(path, source, template):
    compile(source, str(path), "exec")
    fd, temp_path = tempfile.mkstemp(prefix=".stelaxis-patch-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as out:
            out.write(source)
            out.flush()
            os.fsync(out.fileno())
        shutil.copymode(template, temp_path)
        os.replace(temp_path, path)
    finally:
        Path(temp_path).unlink(missing_ok=True)


def migrate_ws(source, replacement):
    # Replace only a recognized retry block, leaving upstream setup and other methods intact.
    start = re.search(r"(?m)^        # (?:NOVA|STELAXIS)-PATCH[^\n]*\r?\n        _(?:nova|stelaxis)_wait =", source)
    if not start:
        return None
    end = re.search(r"(?m)^            raise TimeoutError\(_(?:nova|stelaxis)_last_err[^\n]*\)(?:\r?\n|\Z)", source[start.start():])
    if not end:
        return None
    return source[:start.start()] + replacement + source[start.start() + end.end():]


def patch_source(source, tree, name, old, new, state, backup=None):
    if name == "wsclient_connect":
        options = websocket_options(tree)
        if options is None:
            return None
        new = new.replace("__STELAXIS_KEEPALIVE__", options)
    if backup is not None and old in backup and not MARKERS.search(backup):
        return backup.replace(old, new, 1)
    if old in source and not MARKERS.search(source):
        return source.replace(old, new, 1)
    if state == "legacy_active":
        if name == "wsclient_connect":
            return migrate_ws(source, new)
        migrated = LEGACY.sub("STELAXIS-PATCH", source)
        if name == "drive_fresh_xsrf" and "XSRF refresh failed:" not in migrated:
            pattern = re.compile(r"(?m)^([ \t]*)except Exception:\r?\n[ \t]*pass\r?\n([ \t]*resp = creds\.request\()")
            migrated, count = pattern.subn(
                r'\1except Exception as err:\n\1    typer.echo(f"[colab] XSRF refresh failed: {type(err).__name__}", err=True)\n\2',
                migrated,
                count=1,
            )
            if count != 1:
                return None
        return migrated
    return None


def process(relative, name, old, new, action):
    impact = IMPACTS.get(name, "")
    path = find_file(relative)
    if not path:
        return {"name": name, "status": "missing", "impact": impact}
    result = {"name": name, "impact": impact}
    try:
        source = path.read_text(encoding="utf-8")
        tree = ast.parse(source)
        state = source_state(source, tree, name)
        result["status"] = state
        if action == "status":
            return result
        backup = pristine_backup(path, old, name)
        if action == "rollback":
            if not MARKERS.search(source):
                return {**result, "status": "untouched"}
            if backup is None:
                return {**result, "status": "rollback_unavailable"}
            atomic_write(path, backup, path)
            return {**result, "status": "rolled_back"}
        if state == "active":
            return result
        patched = patch_source(source, tree, name, old, new, state, backup)
        if patched is None:
            return {**result, "status": state if state == "legacy_active" else "unrecognized"}
        if not semantic(ast.parse(patched), name):
            return {**result, "status": "unrecognized"}
        if backup is None and not MARKERS.search(source):
            atomic_write(Path(str(path) + ".stelaxis-orig"), source, path)
        elif backup is not None and not Path(str(path) + ".stelaxis-orig").exists():
            atomic_write(Path(str(path) + ".stelaxis-orig"), backup, path)
        atomic_write(path, patched, path)
        return {**result, "status": "patched"}
    except (OSError, SyntaxError, ValueError) as err:
        return {**result, "status": "error", "error": type(err).__name__}


def distribution_versions():
    versions = {"cli": None, "kernel": None, "requiredKernel": None}
    try:
        cli = metadata.distribution("google-colab-cli")
        versions["cli"] = cli.version
        for req in cli.requires or []:
            match = re.match(r"jupyter[-_]kernel[-_]client\s*\(?\s*==\s*([\w.+-]+)", req, re.I)
            if match:
                versions["requiredKernel"] = match[1]
                break
    except metadata.PackageNotFoundError:
        pass
    try:
        versions["kernel"] = metadata.version("jupyter-kernel-client")
    except metadata.PackageNotFoundError:
        pass
    return versions


def main():
    parser = argparse.ArgumentParser()
    opts = parser.add_mutually_exclusive_group()
    opts.add_argument("--status", action="store_const", dest="action", const="status")
    opts.add_argument("--apply", action="store_const", dest="action", const="apply")
    opts.add_argument("--rollback", action="store_const", dest="action", const="rollback")
    action = parser.parse_args().action or "status"
    results = [process(*patch, action) for patch in PATCHES]
    status = {row["status"] for row in results}
    versions = distribution_versions()
    mismatch = bool(versions["requiredKernel"] and versions["kernel"] != versions["requiredKernel"])
    if status <= {"active", "patched", "legacy_active"} and not mismatch:
        state = "legacy_active" if "legacy_active" in status else "active"
    else:
        state = "degraded"
    ok = (status <= {"rolled_back", "untouched"} if action == "rollback" else state == "active")
    print(json.dumps({"ok": ok, "state": state, "results": results, "versions": versions,
                      "dependencyMismatch": mismatch}))
    return int("error" in status or (action != "status" and not ok))


if __name__ == "__main__":
    sys.exit(main())
