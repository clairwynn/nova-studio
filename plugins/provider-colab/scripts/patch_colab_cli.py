#!/usr/bin/env python3
"""Stelaxis: atomic idempotent hot-fix for google-colab-cli / jupyter-kernel-client in WSL."""

from __future__ import annotations

import json
import os
import py_compile
import shutil
import sys
import sysconfig
import tempfile

MARKER = "STELAXIS-PATCH"

WS_OLD = """        self.connection_thread = Thread(target=self._run_websocket)
        self.connection_thread.start()

        self.connection_ready.wait(timeout=self.timeout)
"""

WS_NEW = """        # STELAXIS-PATCH-V3: isolated per-attempt websocket + 120s handshake + 4x retry on transient SSL EOF
        _stelaxis_wait = max(float(self.timeout or 0), float(os.getenv("JKC_WS_CONNECT_TIMEOUT") or "120"))
        _stelaxis_max_attempts = 4
        _stelaxis_last_err = None
        for _stelaxis_attempt in range(1, _stelaxis_max_attempts + 1):
            self.connection_ready.clear()
            if _stelaxis_attempt > 1:
                _prev_sock = self.kernel_socket
                if _prev_sock is not None:
                    try:
                        _prev_sock.close()
                    except Exception:
                        pass
                _stelaxis_sock = websocket.WebSocketApp(
                    url,
                    header=self._headers,
                    subprotocols=subprotocols,
                    on_close=lambda ws, *a, **kw: self._on_close(ws, *a, **kw) if ws is self.kernel_socket else None,
                    on_open=lambda ws, *a, **kw: self._on_open(ws, *a, **kw) if ws is self.kernel_socket else None,
                    on_message=self._on_message,
                )
                self.kernel_socket = _stelaxis_sock
            else:
                _stelaxis_sock = self.kernel_socket
            self.connection_thread = Thread(
                target=lambda _s=_stelaxis_sock: _s.run_forever() if _s is not None else self._run_websocket(),
                daemon=True,
            )
            self.connection_thread.start()
            _stelaxis_deadline = time.monotonic() + _stelaxis_wait
            _stelaxis_connected = False
            while True:
                if self.connection_ready.wait(timeout=0.5):
                    _stelaxis_connected = True
                    break
                _stelaxis_thread = self.connection_thread
                _stelaxis_dead = _stelaxis_thread is None or not _stelaxis_thread.is_alive()
                if _stelaxis_dead or time.monotonic() >= _stelaxis_deadline:
                    try:
                        if _stelaxis_sock is not None:
                            _stelaxis_sock.close()
                    except Exception:
                        pass
                    _stelaxis_why = "websocket thread exited" if _stelaxis_dead else f"no handshake within {_stelaxis_wait:g}s"
                    _stelaxis_last_err = f"Kernel websocket did not connect ({_stelaxis_why}, attempt {_stelaxis_attempt}/{_stelaxis_max_attempts}): {self.kernel_ws_endpoint}"
                    break
            if _stelaxis_connected:
                break
            if _stelaxis_attempt < _stelaxis_max_attempts:
                time.sleep(min(4.0, float(2 ** (_stelaxis_attempt - 1))))
        else:
            raise TimeoutError(_stelaxis_last_err or f"Kernel websocket did not connect: {self.kernel_ws_endpoint}")
"""

EXEC_OLD = """    try:
        runtime.execute_code(
            "import os, warnings; "
            "warnings.filterwarnings('ignore', message='To exit: use'); "
            "os.makedirs('/content', exist_ok=True); os.chdir('/content')"
        )
    except Exception as e:
"""

EXEC_NEW = """    try:
        runtime.execute_code(
            "import os, warnings; "
            "warnings.filterwarnings('ignore', message='To exit: use'); "
            "os.makedirs('/content', exist_ok=True); os.chdir('/content')",
            timeout=timeout,  # STELAXIS-PATCH: honour --timeout for bootstrap
        )
    except Exception as e:
        try:  # STELAXIS-PATCH: release kernel websocket before failing
            runtime.stop()
        except Exception:
            pass
"""

DRIVE_OLD = """            typer.echo("[colab] Authorizing VM...")
            params["dryrun"] = "false"
            resp = creds.request(
                "POST",
                url,
                params=params,
                headers=headers,
                files={"file_id": (None, "empty.ipynb")},
            )
"""

DRIVE_NEW = """            typer.echo("[colab] Authorizing VM...")
            params["dryrun"] = "false"
            # STELAXIS-PATCH: fetch fresh XSRF token before dryrun=false
            try:
                _stelaxis_tok_resp = creds.request("GET", url, params=params)
                _stelaxis_tok_data = _parse_propagation_response(_stelaxis_tok_resp)
                _stelaxis_fresh = _stelaxis_tok_data.get("token") if get_status_code(_stelaxis_tok_resp) == 200 else None
                if _stelaxis_fresh:
                    headers = {"x-goog-colab-token": _stelaxis_fresh}
            except Exception:
                pass
            resp = creds.request(
                "POST",
                url,
                params=params,
                headers=headers,
                files={"file_id": (None, "empty.ipynb")},
            )
"""

PATCHES = [
    ("jupyter_kernel_client/wsclient.py", "wsclient_connect", WS_OLD, WS_NEW),
    ("colab_cli/commands/execution.py", "exec_bootstrap", EXEC_OLD, EXEC_NEW),
    ("colab_cli/commands/automation.py", "drive_fresh_xsrf", DRIVE_OLD, DRIVE_NEW),
]


def site_dirs() -> list[str]:
    seen: list[str] = []
    for key in ("purelib", "platlib"):
        p = sysconfig.get_paths().get(key)
        if p and p not in seen:
            seen.append(p)
    for p in sys.path:
        if p.endswith("site-packages") and p not in seen:
            seen.append(p)
    return seen


def find_file(rel: str) -> str | None:
    for d in site_dirs():
        candidate = os.path.join(d, rel)
        if os.path.isfile(candidate):
            return candidate
    return None


def apply(rel: str, name: str, old: str, new: str) -> dict:
    path = find_file(rel)
    if not path:
        return {"name": name, "status": "missing", "file": rel}
    with open(path, "r", encoding="utf-8") as f:
        src = f.read()
    on_disk_has_marker = MARKER in src
    if on_disk_has_marker and new in src:
        return {"name": name, "status": "already", "file": path}
    backup = path + ".stelaxis-orig"
    if old not in src:
        if on_disk_has_marker and os.path.isfile(backup):
            with open(backup, "r", encoding="utf-8") as bf:
                orig_src = bf.read()
            if old in orig_src:
                src = orig_src
            else:
                return {"name": name, "status": "unrecognized", "file": path}
        else:
            return {"name": name, "status": "unrecognized", "file": path}

    # Only save .stelaxis-orig when the file currently on disk is unpatched (never overwrite backup with patched file)
    if not on_disk_has_marker:
        shutil.copy2(path, backup)

    patched = src.replace(old, new, 1)
    target_dir = os.path.dirname(os.path.abspath(path))
    fd, tmp_path = tempfile.mkstemp(prefix=".stelaxis-patch-", suffix=".py", dir=target_dir)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(patched)
        py_compile.compile(tmp_path, doraise=True)
        try:
            shutil.copymode(path, tmp_path)
        except Exception:
            pass
        os.replace(tmp_path, path)
        try:
            py_compile.compile(path, doraise=True)
        except Exception:
            pass
    except Exception as e:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except Exception:
            pass
        return {"name": name, "status": "error", "file": path, "error": f"atomic patch failed: {e}"}
    return {"name": name, "status": "patched", "file": path}


def main() -> int:
    results = [apply(rel, name, old, new) for rel, name, old, new in PATCHES]
    degraded = any(r["status"] == "unrecognized" for r in results)
    ok = all(r["status"] in ("patched", "already") for r in results)
    print(json.dumps({"ok": ok, "degraded": degraded, "python": sys.executable, "results": results}, ensure_ascii=False))
    return 0 if (ok or degraded) else 1


if __name__ == "__main__":
    sys.exit(main())
