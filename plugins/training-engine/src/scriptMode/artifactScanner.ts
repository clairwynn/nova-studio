/** Executed on the target. A zero exit, a pre-existing file or an optimizer checkpoint cannot certify delivery. */
export const ARTIFACT_SCANNER = String.raw`def artifact_scan(output):
    if output.is_symlink() or output.resolve() != output.absolute() or not output.is_dir():
        raise RuntimeError("invalid output directory")
    rejected = re.compile(r"(?:^|[._-])(?:state|states|training|optim(?:izer)?|optimizers|scheduler|schedulers|rng|random|scaler|trainer|training_args|global_step|momentum)(?:$|[._-]|\d)", re.I)
    def allowed(name):
        return not (name.startswith(".") or rejected.search(name) or name.lower() in ("__pycache__", "cache", "logs"))
    candidates = {}
    for folder, dirs, names in os.walk(output, followlinks=False):
        base = Path(folder)
        dirs[:] = [d for d in dirs if allowed(d) and not (base / d).is_symlink()]
        for name in names:
            file = base / name
            if not allowed(name) or file.is_symlink() or not file.is_file():
                continue
            if file.suffix.lower() not in (".safetensors", ".pt", ".ckpt"):
                config = base / "adapter_config.json"
                if name != "adapter_model.bin" or not config.is_file() or config.is_symlink():
                    continue
            stat = file.stat()
            if stat.st_nlink != 1 or file.resolve() != file.absolute():
                continue
            candidates[file.relative_to(output).as_posix()] = stat.st_size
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
    except Exception:
        return False

def new_weights(output, previous):
    candidates = artifact_scan(output)
    result = []
    for name, size in candidates.items():
        if name in previous or size <= 0:
            continue
        item = output / name
        ok = valid_safetensors(item,size) if item.suffix.lower()==".safetensors" else valid_torch_checkpoint(item)
        if ok:
            result.append(item)
    return sorted(result)`;
