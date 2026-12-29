/** Executed on the target. A zero exit, a pre-existing file or an optimizer checkpoint cannot certify delivery. */
export const ARTIFACT_SCANNER = String.raw`def skipped(name, reason):
    # Never interpolate raw paths or exception text into the telemetry channel.
    print("[artifact] " + json.dumps(str(name)[:240]) + ": " + reason, file=sys.stderr, flush=True)

def artifact_scan(output, snapshot=False):
    if output.is_symlink() or output.resolve() != output.absolute() or not output.is_dir():
        raise RuntimeError("invalid output directory")
    rejected = re.compile(r"(?:optim(?:izers?)?|schedulers?|(?:random|rng)(?:_states?)?|scaler|states?|training_args|training_state|trainer_state|global_step|momentum)(?:_states?)?(?:[._-]?\d+)?", re.I)
    excluded = {"__pycache__", "cache", "logs", "training.safetensors"}
    def ignored(path):
        if (path.name.startswith(".") or path.name.lower() in excluded or rejected.fullmatch(path.stem)
                or path.is_symlink() or path.resolve() != path.absolute()):
            if not snapshot:
                skipped(path.relative_to(output), "reserved state, cache or link")
            return True
        return False
    candidates = {}
    for folder, dirs, names in os.walk(output, followlinks=False):
        base = Path(folder)
        dirs[:] = [d for d in dirs if not ignored(base / d)]
        for name in names:
            file = base / name
            if ignored(file) or not file.is_file():
                continue
            if file.suffix.lower() not in (".safetensors", ".pt", ".pth", ".ckpt", ".bin"):
                continue
            rel = file.relative_to(output).as_posix()
            stat = file.stat()
            if stat.st_nlink != 1:
                skipped(rel, "multiple links")
                continue
            candidates[rel] = (stat.st_size, stat.st_mtime_ns, digest(file) if snapshot else None)
    return candidates

def valid_safetensors(file, size):
    widths = {"F64":8, "I64":8, "U64":8, "F32":4, "I32":4, "U32":4, "F16":2, "BF16":2,
              "U16":2, "I16":2, "I8":1, "U8":1, "BOOL":1, "F8_E4M3":1, "F8_E5M2":1, "F8_E4M3FN":1}
    def unique(items):
        obj = dict(items)
        if len(obj) != len(items):
            raise ValueError("duplicate key")
        return obj
    with file.open("rb") as f:
        header = int.from_bytes(f.read(8), "little")
        if not (2 <= header <= 100 * 1024**2 and 8 + header < size):
            return False
        try:
            fields = json.loads(f.read(header), object_pairs_hook=unique)
        except (ValueError, UnicodeError, RecursionError):
            return False
    if not isinstance(fields,dict):
        return False
    ranges, weight = [], False
    for key, value in fields.items():
        if not isinstance(value, dict):
            return False
        if key == "__metadata__":
            if any(not isinstance(x,str) for x in value.values()):
                return False
            continue
        shape, dtype, offsets = value.get("shape"), value.get("dtype"), value.get("data_offsets")
        if (not key or not isinstance(shape, list) or len(shape)>32 or not isinstance(dtype,str) or dtype not in widths or
                not isinstance(offsets,list) or len(offsets)!=2 or any(type(x) is not int for x in offsets)):
            return False
        length = widths[dtype]
        for dim in shape:
            if type(dim) is not int or not 0 <= dim <= 2**40:
                return False
            length *= dim
        if offsets[1]-offsets[0] != length:
            return False
        ranges.append(tuple(offsets))
        if shape and length and not re.search(r"(?:^|[._])(?:optimizer|rng|scheduler|scaler|exp_avg|exp_avg_sq|momentum|step)(?:$|[._])",key,re.I):
            weight = True
    cursor = 0
    for start, end in sorted(ranges):
        if start != cursor:
            return False
        cursor = end
    return weight and cursor == size - header - 8

def valid_torch_checkpoint(file):
    try:
        import torch
        state = torch.load(file, weights_only=True, map_location="meta")
        if not isinstance(state,dict) or any(k in state for k in ("optimizer","optimizer_state_dict","rng_state","param_groups")):
            return False
        weights = state.get("state_dict", state)
        return isinstance(weights,dict) and any(isinstance(k,str) and isinstance(v,torch.Tensor) and
            v.is_floating_point() and v.ndim > 0 and v.numel() > 0 and
            not re.search(r"(?:^|\.)(?:optimizer|rng|scheduler|scaler|exp_avg|exp_avg_sq)(?:$|\.)",k,re.I)
            for k,v in weights.items())
    except Exception as exc:
        skipped(file.name, "torch weights_only: " + type(exc).__name__)
        return False

def new_weights(output, previous):
    candidates = artifact_scan(output)
    result = []
    for name, (size, modified, _) in candidates.items():
        if size <= 0:
            skipped(name, "empty output")
            continue
        item = output / name
        old = previous.get(name)
        if old and old[0] == size and old[2] == digest(item):
            skipped(name, "unchanged" if old[1] == modified else "only timestamp changed")
            continue
        ok = valid_safetensors(item,size) if item.suffix.lower()==".safetensors" else valid_torch_checkpoint(item)
        if ok:
            result.append(item)
        else:
            skipped(name, "invalid checkpoint or no weight tensors")
    return sorted(result)`;
