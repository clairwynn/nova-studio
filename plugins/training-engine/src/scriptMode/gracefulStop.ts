// Insert the writer under the existing control writer lock. Do not use this as a stop acknowledgement.
export const SCRIPT_GRACEFUL_MARKER = String.raw`def publish_script_graceful_marker(root, body):
    import tempfile
    config = root / "_host_config.json"
    if not config.is_file() or config.is_symlink() or config.resolve() != config.absolute():
        return
    if config.stat().st_size > 4 * 1024**2 or json.loads(config.read_bytes()).get("mode") != "script":
        return
    marker = root / ".stelaxis_graceful_stop"
    data = json.dumps({"schemaVersion":1, "kind":"graceful_stop", **json.loads(body)}).encode()
    if marker.is_symlink() or (marker.exists() and (not marker.is_file() or marker.stat().st_nlink != 1)):
        raise SystemExit("invalid graceful stop marker")
    if marker.exists():
        if marker.stat().st_size != len(data) or marker.read_bytes() != data:
            raise SystemExit("graceful stop marker already belongs to another request")
        return
    with tempfile.NamedTemporaryFile(dir=root, prefix=".stelaxis-stop-", delete=False) as fd:
        staged = Path(fd.name)
        try:
            fd.write(data)
            fd.flush()
            os.fsync(fd.fileno())
        except BaseException:
            fd.close()
            staged.unlink(missing_ok=True)
            raise
    try:
        os.link(staged, marker)
    finally:
        staged.unlink(missing_ok=True)`;

export const SCRIPT_GRACEFUL_CLEANUP = String.raw`def acknowledged_script_stop(root, event):
    rid = event.get("requestId")
    if event.get("status") != "stopped" or not isinstance(rid, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", rid):
        return None
    try:
        for file, expected in (
                (root / ".stelaxis_graceful_stop", {"schemaVersion":1,"kind":"graceful_stop","requestId":rid}),
                (root / "control" / "graceful_stop.json", {"requestId":rid})):
            if file.is_symlink() or file.resolve() != file.absolute() or not file.is_file():
                return None
            info = file.stat()
            if info.st_nlink != 1 or info.st_size > 65536 or json.loads(file.read_bytes()) != expected:
                return None
        return rid
    except (OSError, ValueError, RecursionError):
        return None

def clear_script_graceful_marker(root):
    marker = root / ".stelaxis_graceful_stop"
    try:
        if not marker.is_file() or marker.is_symlink() or marker.resolve() != marker.absolute():
            return
        stat = marker.stat()
        if stat.st_nlink != 1 or stat.st_size > 65536:
            return
        body = json.loads(marker.read_bytes())
        if isinstance(body, dict) and body.get("schemaVersion") == 1 and body.get("kind") == "graceful_stop":
            marker.unlink()
    except (OSError, ValueError, RecursionError):
        log_line("[control] could not clear graceful stop marker", sys.stderr)`;
