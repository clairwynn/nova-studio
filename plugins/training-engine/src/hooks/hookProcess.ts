export const HOOK_PROCESS = String.raw`cancelled = threading.Event()
log_lock = threading.Lock()

def log_line(message, stream=None):
    with log_lock:
        print(message, file=stream or sys.stdout, flush=True)

def signal_tree(proc, force=False):
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL if force else signal.SIGTERM)
        elif proc.poll() is None:
            system = Path(os.environ.get("SystemRoot", r"C:\Windows"))
            tool = system / "System32" / "taskkill.exe"
            result = subprocess.run([str(tool), "/PID", str(proc.pid), "/T", "/F"],
                timeout=4, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if result.returncode and proc.poll() is None:
                proc.kill()
    except (OSError, subprocess.TimeoutExpired):
        if proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass

def terminate(proc, grace):
    signal_tree(proc)
    try:
        return proc.wait(timeout=grace)
    except subprocess.TimeoutExpired:
        signal_tree(proc, force=True)
        return proc.wait(timeout=5)

def process_group():
    if os.name == "nt":
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    return {"start_new_session": True}

def clean_environment():
    allowed = {"PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "SYSTEMROOT", "TEMP", "TMP",
               "VIRTUAL_ENV", "CUDA_VISIBLE_DEVICES", "LD_LIBRARY_PATH", "WINDIR", "PATHEXT"}
    return {key: value for key, value in os.environ.items() if key.upper() in allowed}

def bash_path():
    found = shutil.which("bash")
    if found and os.name == "nt" and Path(found).parent.name.lower() in ("system32", "sysnative", "windowsapps"):
        for directory in os.get_exec_path():
            candidate = Path(directory) / "bash.exe"
            if candidate.parent.name.lower() not in ("system32", "sysnative", "windowsapps") and candidate.is_file():
                return str(candidate)
        raise OSError("native Bash is not installed")
    return found or "bash"

def powershell_path():
    return shutil.which("pwsh") or (shutil.which("powershell.exe") if os.name == "nt" else None)

def capture_process(command, cwd, env, timeout, cancellation):
    started = time.monotonic()
    if cancellation.is_set():
        return 130, "", "", 0
    try:
        proc = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, **process_group())
    except OSError as exc:
        return 126, "", type(exc).__name__, int((time.monotonic() - started) * 1000)
    tails = [bytearray(), bytearray()]

    def drain(stream, tail):
        try:
            with stream:
                for part in iter(lambda: stream.read1(4096), b""):
                    tail.extend(part)
                    del tail[:-4096]
        except OSError:
            pass

    readers = [threading.Thread(target=drain, args=(stream, tail), daemon=True)
               for stream, tail in zip((proc.stdout, proc.stderr), tails)]
    for reader in readers:
        reader.start()
    code = None
    try:
        while proc.poll() is None:
            if cancellation.wait(0.1):
                code = 130
                break
            if time.monotonic() - started >= timeout:
                code = 124
                break
        if code is not None:
            terminate(proc, 2)
        else:
            code = proc.returncode
        for reader in readers:
            reader.join(0.4)
        if any(reader.is_alive() for reader in readers):
            signal_tree(proc, force=True)
            for reader in readers:
                reader.join(0.4)
    finally:
        if proc.poll() is None:
            terminate(proc, 2)
    decoded = [bytes(tail).decode("utf-8", "replace") for tail in tails]
    return code, decoded[0], decoded[1], int((time.monotonic() - started) * 1000)`;
