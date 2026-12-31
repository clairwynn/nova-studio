// Only the host chooses the interpreter. Never run a user script without an isolated token.
export const WINDOWS_HOOK_SANDBOX = String.raw`# Short-lived Windows AppContainer, no declared capabilities, one process in a kill-on-close job.
# The launcher is trusted. Only the lowbox child sees the approved script as executable input.
def restricted_process(command, cwd, env, timeout, cancellation):
    import ctypes as c, msvcrt, uuid
    from ctypes import wintypes as w
    from contextlib import ExitStack
    if sys.platform != "win32":
        raise OSError("AppContainer requires Windows")
    P, D, S, Q = c.c_void_p, w.DWORD, w.LPCWSTR, c.c_size_t
    k, a, userenv = (c.WinDLL(name, use_last_error=True) for name in ("kernel32", "advapi32", "userenv"))
    def fn(lib, name, result, *args):
        f = getattr(lib, name)
        f.restype, f.argtypes = result, args
        return f
    def check(value):
        if not value:
            raise c.WinError(c.get_last_error())
        return value

    class Startup(c.Structure):
        _fields_ = [("cb", D), ("reserved", S), ("desktop", S), ("title", S),
                    *[(n, D) for n in "x y w h cw ch fill flags".split()],
                    ("show", w.WORD), ("pad", w.WORD), ("extra", P),
                    ("stdin", P), ("stdout", P), ("stderr", P), ("attrs", P)]
    class Info(c.Structure):
        _fields_ = [("process", P), ("thread", P), ("pid", D), ("tid", D)]
    class Caps(c.Structure):
        _fields_ = [("sid", P), ("caps", P), ("count", D), ("reserved", D)]
    class Limits(c.Structure):
        _fields_ = [("proc_time", c.c_int64), ("job_time", c.c_int64), ("flags", D),
                    ("min_ws", Q), ("max_ws", Q), ("active", D), ("affinity", Q),
                    ("priority", D), ("scheduling", D)]
    class ExtendedLimits(c.Structure):
        _fields_ = [("basic", Limits), ("io", c.c_uint64*6), ("proc_memory", Q), ("memory", Q),
                    ("peak_proc", Q), ("peak_job", Q)]
    start = time.monotonic()
    close = fn(k, "CloseHandle", w.BOOL, P)
    with ExitStack() as cleanup:
        sid = P()
        profile = "Stelaxis.Hook." + uuid.uuid4().hex
        make = fn(userenv, "CreateAppContainerProfile", c.c_long, S, S, S, P, D, P)
        remove = fn(userenv, "DeleteAppContainerProfile", c.c_long, S)
        status = make(profile, profile, "Stelaxis temporary hook", None, 0, c.byref(sid))
        if status != 0 or not sid.value:
            raise OSError("AppContainer is unavailable (%08x)" % (status & 0xffffffff))
        def drop_profile():
            for retry in range(12):
                if remove(profile) == 0:
                    return
                time.sleep(0.1)
            raise OSError("Temporary AppContainer cleanup failed: " + profile)
        cleanup.callback(drop_profile)
        cleanup.callback(fn(a, "FreeSid", P, P), sid)
        name = w.LPWSTR()
        check(fn(a, "ConvertSidToStringSidW", w.BOOL, P, P)(sid, c.byref(name)))
        cleanup.callback(fn(k, "LocalFree", P, P), name)
        system = Path(os.environ["SystemRoot"]) / "System32"
        # Grant only this per-test identity access to the new scratch tree.
        def acl(directory, *args):
            subprocess.run([str(system / "icacls.exe"), str(directory), *args], check=True, timeout=8,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           creationflags=subprocess.CREATE_NO_WINDOW)
        # Python's private TemporaryDirectory for event.json can disable inherited
        # permissions. Grant both directories explicitly, before any user code runs.
        event_dir = Path(env["STELAXIS_HOOK_EVENT_FILE"]).parent
        if (event_dir.parent != root or not event_dir.name.startswith(".hook-") or
                event_dir.resolve(strict=True) != event_dir or root.resolve(strict=True) != root):
            raise OSError("Unexpected hook directory")
        for scratch in (root, event_dir):
            acl(scratch, "/grant", "*" + name.value + ":(OI)(CI)M")
            acl(scratch, "/setintegritylevel", "(OI)(CI)L")
        init = fn(k, "InitializeProcThreadAttributeList", w.BOOL, P, D, D, P)
        update = fn(k, "UpdateProcThreadAttribute", w.BOOL, P, D, Q, P, Q, P, P)
        size = Q()
        init(None, 2, 0, c.byref(size))
        attributes = c.create_string_buffer(size.value)
        check(init(attributes, 2, 0, c.byref(size)))
        cleanup.callback(fn(k, "DeleteProcThreadAttributeList", None, P), attributes)
        caps = Caps(sid, None, 0, 0)
        check(update(attributes, 0, 0x20009, c.byref(caps), c.sizeof(caps), None, None))
        job = check(fn(k, "CreateJobObjectW", P, P, S)(None, None))
        cleanup.callback(close, job)
        limits = ExtendedLimits()
        limits.basic.flags = 0x2000 | 0x8 | 0x100
        limits.basic.active = 1
        limits.proc_memory = 256 * 1024**2
        assign = fn(k, "SetInformationJobObject", w.BOOL, P, D, P, D)
        check(assign(job, 9, c.byref(limits), c.sizeof(limits)))
        ui_restrictions = D(0xff)
        check(assign(job, 4, c.byref(ui_restrictions), c.sizeof(ui_restrictions)))
        childenv = {key:value for key,value in env.items()
                    if key.upper() in ("SYSTEMROOT","WINDIR","PATHEXT","STELAXIS_RUN_DIR",
                                       "STELAXIS_HOOK_EVENT_FILE","STELAXIS_ARTIFACTS_FILE")}
        command = list(command)
        if Path(command[0]).name.lower()=="bash.exe":
            # Git's bin launcher normally forks the actual shell. A dry run
            # has one process, so run its sibling directly when present.
            native = Path(command[0]).parent.parent / "usr" / "bin" / "bash.exe"
            if native.is_file():
                command[0] = str(native)
        command[0] = str(Path(command[0]).resolve(strict=True))
        if os.path.samefile(command[0], sys.executable):
            # Do not change permissions on the installed interpreter or expose site-packages.
            import zipfile
            stage = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix="stelaxis-hook-runtime-")))
            install = Path(sys.base_prefix)
            py = "python%d%d" % sys.version_info[:2]
            for file in ("python.exe", py+".dll", "vcruntime140.dll", "vcruntime140_1.dll", "python3.dll"):
                if (install/file).is_file():
                    shutil.copyfile(install/file, stage/file)
            lib = install / "Lib"
            with zipfile.ZipFile(stage/(py+".zip"), "w") as bundle:
                for package in ("json", "collections", "re", "urllib"):
                    for f in (lib/package).glob("*.py"):
                        bundle.write(f, f.relative_to(lib).as_posix())
                modules = ("encodings/__init__ encodings/aliases encodings/_win_cp_codecs encodings/ascii encodings/utf_8 encodings/utf_8_sig "
                           "encodings/utf_16 encodings/utf_16_le encodings/latin_1 encodings/mbcs encodings/gbk "
                           "encodings/cp1252 enum functools reprlib keyword operator types copyreg abc io codecs "
                           "warnings stat ntpath genericpath os _collections_abc pathlib fnmatch ipaddress contextlib "
                           "weakref _weakrefset struct traceback linecache tokenize token textwrap string").split()
                for module in modules:
                    f = lib/(module+".py")
                    if f.is_file():
                        bundle.write(f, module+".py")
            (stage/(py+"._pth")).write_text(".\n"+py+".zip\n", "ascii")
            acl(stage, "/grant", "*" + name.value + ":(OI)(CI)RX")
            command = [str(stage/"python.exe"), "-I", "-B", "-S", "-X", "utf8", command[-1]]
        childenv.update(PATH=str(system), HOME=str(root), USERPROFILE=str(root), TMP=str(root),
                        TEMP=str(root), APPDATA=str(root), LOCALAPPDATA=str(root))
        block = c.create_unicode_buffer("\0".join(key+"="+value for key,value in
                sorted(childenv.items(), key=lambda pair:pair[0].upper()))+"\0\0")
        si = Startup()
        si.cb, si.flags = c.sizeof(si), 0x100
        si.attrs = c.addressof(attributes)
        pi = Info()
        commandline = c.create_unicode_buffer(subprocess.list2cmdline(command))
        create = fn(k, "CreateProcessW", w.BOOL, S, w.LPWSTR, P, P, w.BOOL, D, P, S, P, P)
        terminate = fn(k, "TerminateProcess", w.BOOL, P, w.UINT)
        wait = fn(k, "WaitForSingleObject", D, P, D)
        tails = [bytearray(), bytearray()]
        read, write = [], []
        def drain(stream, tail):
            try:
                for part in iter(lambda:stream.read(4096), b""):
                    tail.extend(part)
                    del tail[:-4096]
            except OSError:
                pass
        with ExitStack() as pipes:
            null = pipes.enter_context(open(os.devnull, "rb"))
            for i in range(2):
                r, wr = os.pipe()
                read.append(cleanup.enter_context(os.fdopen(r, "rb", buffering=0)))
                write.append(pipes.enter_context(os.fdopen(wr, "wb", buffering=0)))
            handles = (P*3)(*(msvcrt.get_osfhandle(f.fileno()) for f in [null, *write]))
            for h in handles:
                os.set_handle_inheritable(h, True)
            si.stdin, si.stdout, si.stderr = handles
            check(update(attributes, 0, 0x20002, handles, c.sizeof(handles), None, None))
            if cancellation.is_set():
                return 130, "", "", 0
            check(create(command[0], commandline, None, None, True, 0x08080404, block, str(cwd), c.byref(si), c.byref(pi)))
            cleanup.callback(close, pi.process)
            cleanup.callback(close, pi.thread)
        try:
            check(fn(k, "AssignProcessToJobObject", w.BOOL, P, P)(job, pi.process))
            token = P()
            check(fn(a, "OpenProcessToken", w.BOOL, P, D, P)(pi.process, 8, c.byref(token)))
            cleanup.callback(close, token)
            query = fn(a, "GetTokenInformation", w.BOOL, P, D, P, D, P)
            active, used = D(), D()
            check(query(token, 29, c.byref(active), c.sizeof(active), c.byref(used)))
            if active.value != 1:
                raise OSError("AppContainer token is absent")
            query(token, 31, None, 0, c.byref(used))
            info = c.create_string_buffer(used.value)
            check(query(token, 31, info, c.sizeof(info), c.byref(used)))
            actual = c.cast(info, c.POINTER(P))[0]
            check(fn(a, "EqualSid", w.BOOL, P, P)(actual, sid))
            readers = [threading.Thread(target=drain, args=(f,tail), daemon=True) for f,tail in zip(read,tails)]
            for thread in readers:
                thread.start()
            if cancellation.is_set():
                return 130, "", "", 0
            # A revocation, cancellation or closed host before final confirmation
            # must not turn the suspended interpreter into a running process.
            print("__STELAXIS_HOOK_ARMED__", flush=True)
            if sys.stdin.buffer.readline(8) != b"GO\n":
                return 130, "", "", 0
            def monitor_cancel():
                try:
                    os.read(sys.stdin.fileno(), 1)
                except OSError:
                    pass
                cancellation.set()
            threading.Thread(target=monitor_cancel, daemon=True).start()
            if fn(k, "ResumeThread", D, P)(pi.thread)==0xffffffff:
                raise c.WinError(c.get_last_error())
            running = time.monotonic()
            while wait(pi.process, 60)==258:
                if cancellation.is_set() or time.monotonic()-running>=timeout:
                    return (130 if cancellation.is_set() else 124), "", "", int((time.monotonic()-start)*1000)
            code = D()
            check(fn(k, "GetExitCodeProcess", w.BOOL, P, P)(pi.process, c.byref(code)))
            for thread in readers:
                thread.join(1)
            if any(t.is_alive() for t in readers):
                raise OSError("Hook output incomplete")
            out, err = [bytes(t).decode("utf-8", "replace") for t in tails]
            if code.value >= 0xc0000000 and not err:
                err = "Interpreter unavailable in the isolated environment (Windows 0x%08x)" % code.value
            return code.value,out,err,int((time.monotonic()-start)*1000)
        finally:
            if wait(pi.process, 0)!=0:
                terminate(pi.process, 1)
                wait(pi.process, 2500)`;
