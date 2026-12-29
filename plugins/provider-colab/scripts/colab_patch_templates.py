WS_OLD = """        self.connection_thread = Thread(target=self._run_websocket)
        self.connection_thread.start()

        self.connection_ready.wait(timeout=self.timeout)
"""

WS_NEW = """        # STELAXIS-PATCH-V4: isolated per-attempt websocket + 120s handshake + 4x retry on transient SSL EOF
        _stelaxis_wait = max(float(self.timeout or 0), float(os.getenv("JKC_WS_CONNECT_TIMEOUT") or "120"))
        _stelaxis_max_attempts = 4
        _stelaxis_last_err = None
        import logging as _stelaxis_logging
        def _stelaxis_connect(sock):
            try:
                sock.run_forever(__STELAXIS_KEEPALIVE__)
            except BaseException as err:
                _stelaxis_logging.getLogger(__name__).warning("Kernel websocket thread exited: %s", type(err).__name__)

        for _stelaxis_attempt in range(1, _stelaxis_max_attempts + 1):
            _prev_sock = self.kernel_socket
            self.kernel_socket = None
            if _prev_sock is not None:
                try:
                    _prev_sock.close()
                except Exception:
                    pass
            self.connection_ready.clear()
            _stelaxis_sock = websocket.WebSocketApp(
                url,
                header=self._headers,
                subprotocols=subprotocols,
                on_close=lambda ws, *a, **kw: self._on_close(ws, *a, **kw) if ws is self.kernel_socket else None,
                on_open=lambda ws, *a, **kw: self._on_open(ws, *a, **kw) if ws is self.kernel_socket else None,
                on_message=lambda ws, *a, **kw: self._on_message(ws, *a, **kw) if ws is self.kernel_socket else None,
            )
            self.kernel_socket = _stelaxis_sock
            self.connection_thread = Thread(target=_stelaxis_connect, args=(_stelaxis_sock,), daemon=True)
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
                    self.kernel_socket = None
                    try:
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
                else:
                    typer.echo("[colab] XSRF refresh returned no token", err=True)
            except Exception as err:
                typer.echo(f"[colab] XSRF refresh failed: {type(err).__name__}", err=True)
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
