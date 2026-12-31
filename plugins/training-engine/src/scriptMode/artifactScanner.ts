/** Executed on the target. A zero exit, a pre-existing file or an optimizer checkpoint cannot certify delivery. */
export const ARTIFACT_SCANNER = String.raw`def skipped(name, reason):
    # Never interpolate raw paths or exception text into the telemetry channel.
    print("[artifact] " + json.dumps(visible_line(str(name)[:240])) + ": " + reason, file=sys.stderr, flush=True)

rejected_artifact = re.compile(r"(?:optim(?:izers?)?|schedulers?|(?:random|rng)(?:_states?)?|scaler|states?|training_args|training_state|trainer_state|global_step|momentum)(?:_states?)?(?:[._-]?\d+)?", re.I)
reserved_artifact_names = {"__pycache__", "cache", "logs", "training.safetensors"}

def reserved_artifact(path):
    return path.name.startswith(".") or path.name.lower() in reserved_artifact_names or rejected_artifact.fullmatch(path.stem)

def artifact_scan(output, snapshot=False):
    if output.is_symlink() or output.resolve() != output.absolute() or not output.is_dir():
        raise RuntimeError("invalid output directory")
    def ignored(path):
        if (reserved_artifact(path)
                or path.is_symlink() or path.resolve() != path.absolute()):
            if not snapshot:
                skipped(path.relative_to(output), "reserved state, cache or link")
            return True
        return False
    candidates = {}
    suffixes = {".safetensors", ".pt", ".pth", ".ckpt", ".bin", ".gguf", ".onnx"}
    suffixes.update(settings.get("artifactExtensions", []))
    for folder, dirs, names in os.walk(output, followlinks=False):
        base = Path(folder)
        dirs[:] = [d for d in dirs if not ignored(base / d)]
        for name in names:
            file = base / name
            if ignored(file) or not file.is_file():
                continue
            if file.suffix.lower() not in suffixes:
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

def valid_gguf_header(file, size):
    widths = {0:1, 1:1, 2:2, 3:2, 4:4, 5:4, 6:4, 7:1, 10:8, 11:8, 12:8}
    rem = [min(size, 64 * 1024**2)]
    with file.open("rb") as f:
        def take(n, skip=False):
            if n < 0 or n > rem[0]:
                raise ValueError("truncated")
            rem[0] -= n
            if skip:
                f.seek(n, 1)
                return b""
            part = f.read(n)
            if len(part) != n:
                raise ValueError("truncated")
            return part
        def num(n):
            return int.from_bytes(take(n), "little")
        def skip_val(kind, count=1, depth=0):
            if depth > 4 or count > 250000:
                raise ValueError("depth")
            if kind in widths:
                take(count * widths[kind], True)
            elif kind == 8:
                for _ in range(count):
                    take(num(8), True)
            elif kind == 9:
                for _ in range(count):
                    skip_val(num(4), num(8), depth + 1)
            else:
                raise ValueError("kind")
        if take(4) != b"GGUF" or num(4) not in (2, 3):
            return False
        tensors, kvs = num(8), num(8)
        if not 0 < tensors <= 250000 or kvs > 250000:
            return False
        alignment = 32
        for _ in range(kvs):
            length = num(8)
            if not 0 < length <= 4096:
                return False
            key, kind = take(length), num(4)
            if key == b"general.alignment":
                if kind != 4:
                    return False
                alignment = num(4)
                if not 0 < alignment <= 65536 or alignment & (alignment - 1):
                    return False
            else:
                skip_val(kind)
        # Without GGUFReader accept only layouts whose tensor spans we can verify.
        layouts = {0:(1,4), 1:(1,2), 2:(32,18), 3:(32,20), 6:(32,22), 7:(32,24), 8:(32,34),
                   10:(256,84), 11:(256,110), 12:(256,144), 13:(256,176), 14:(256,210),
                   24:(1,1), 25:(1,2), 26:(1,4), 27:(1,8), 28:(1,8), 30:(1,2)}
        names, spans = set(), []
        for _ in range(tensors):
            name_len = num(8)
            if not 0 < name_len <= 4096:
                return False
            name = take(name_len)
            if name in names or b"\x00" in name:
                return False
            names.add(name)
            rank = num(4)
            if not 0 < rank <= 8:
                return False
            dimensions = [num(8) for _ in range(rank)]
            kind, offset = num(4), num(8)
            if min(dimensions) <= 0 or kind not in layouts or offset % alignment:
                return False
            block, width = layouts[kind]
            if dimensions[0] % block:
                return False
            spans.append((offset, offset + math.prod(dimensions) // block * width))
        available, end = size - ((f.tell() + alignment - 1) // alignment * alignment), 0
        for start, stop in sorted(spans):
            if start < end or stop > available:
                return False
            end = stop
        return True

def valid_special(file, suffix, size):
    if suffix == ".gguf":
        try:
            from gguf import GGUFReader
        except ImportError:
            return valid_gguf_header(file, size)
        tensors = GGUFReader(str(file), mode="r").tensors
        return bool(tensors) and all(item.n_bytes > 0 and item.data.nbytes == item.n_bytes for item in tensors)
    import onnx
    graph = onnx.load_model(str(file), load_external_data=False)
    if any(item.data_location == onnx.TensorProto.EXTERNAL for item in graph.graph.initializer):
        return False
    onnx.checker.check_model(graph, full_check=False)
    return any(tensor.dims and all(n > 0 for n in tensor.dims)
               and (tensor.raw_data or tensor.float_data or tensor.double_data or tensor.int32_data
                    or tensor.int64_data or tensor.uint64_data)
               for tensor in graph.graph.initializer)

def verified_weight(file, previous):
    label = file.relative_to(output).as_posix()
    suffix = file.suffix.lower()
    extras = settings.get("artifactExtensions", [])
    regular = {".safetensors", ".pt", ".pth", ".ckpt", ".bin", ".gguf", ".onnx"}
    if (suffix not in regular and suffix not in extras) or safe_output_path(output_label(file)) != file:
        return None
    if any(reserved_artifact(Path(part)) for part in Path(label).parts):
        skipped(label, "reserved state")
        return None
    try:
        stat = file.stat()
        if stat.st_size <= 0 or stat.st_nlink != 1:
            skipped(label, "empty or linked output")
            return None
        fingerprint = digest(file)
        old = previous.get(label)
        if old and old[0] == stat.st_size and old[2] == fingerprint:
            skipped(label, "unchanged" if old[1] == stat.st_mtime_ns else "only timestamp changed")
            return None
        if suffix == ".safetensors":
            ok = valid_safetensors(file, stat.st_size)
        elif suffix in (".gguf", ".onnx"):
            ok = valid_special(file, suffix, stat.st_size)
        else:
            ok = valid_safetensors(file, stat.st_size) or valid_torch_checkpoint(file)
        latest = file.stat()
        if ok and (latest.st_size,latest.st_mtime_ns,latest.st_ino,latest.st_nlink) == (stat.st_size,stat.st_mtime_ns,stat.st_ino,1):
            return fingerprint
        skipped(label, "invalid, changed or missing weight tensors")
    except Exception as exc:
        skipped(label, "weight validation: " + type(exc).__name__)
    return None

def new_weights(output, previous):
    return sorted(output / name for name in artifact_scan(output) if verified_weight(output / name, previous))`;
