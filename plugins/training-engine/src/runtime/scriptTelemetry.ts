export const SCRIPT_REDACTION = String.raw`def visible_line(text):
    for value in sorted(secret_values, key=len, reverse=True):
        if value:
            text = text.replace(value, "__REDACTED__")
    if re.search(r"\b(?:hf_|ghp_|sk-)[A-Za-z0-9_-]{12,}|\bBearer\s+\S+|https?://[^\s/]*@", text, re.I):
        return "__REDACTED__"
    sensitive = re.compile(r"(?i)(\b(?:[a-z0-9_-]*[_-])?(?:api[_-]?key|secret|cookie|token|password|authorization)[\"']?\s*[:=]\s*)(\"[^\"]*\"|'[^']*'|[^\s,;}]+)")
    def redact(match):
        key = match.group(1).split("=")[0].split(":")[0].strip().lower().strip("\"'")
        value = match.group(2).strip("\"'")
        return match.group(0) if key in ("token", "max_token", "num_token", "keep_token") and value.isascii() and value.isdecimal() else match.group(1) + "__REDACTED__"
    return sensitive.sub(redact, text).rstrip("\r\n")`;

export const SCRIPT_TELEMETRY = SCRIPT_REDACTION + String.raw`

def read_event(line):
    if not line.startswith(prefix):
        return {}
    def reject_constant(value):
        raise ValueError(value)
    def parse_number(value):
        parsed = float(value)
        return parsed if math.isfinite(parsed) else reject_constant(value)
    try:
        parsed = json.loads(line[len(prefix):], parse_constant=reject_constant, parse_float=parse_number)
        return parsed if isinstance(parsed, dict) else {}
    except (ValueError, RecursionError):
        return {}

def worker_lines(stream):
    limit = 65536
    while True:
        raw = stream.readline(limit + 1)
        if not raw:
            return
        if len(raw) > limit:
            more = raw
            while more and not more.endswith(b"\n"):
                more = stream.readline(limit + 1)
            yield raw[:limit].decode("utf-8", "replace") + " [line truncated]", True
        else:
            yield raw.decode("utf-8", "replace"), False

number = r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"
text_fields = {
    "lr": re.compile(r"\b(?:lr|learning_rate)\s*[:=]\s*(" + number + ")", re.I),
    "epoch": re.compile(r"\bepoch\s*[:= ]\s*(" + number + ")", re.I),
    "etaSec": re.compile(r"\b(?:eta|eta_sec)\s*[:=]\s*(" + number + r")\s*s?\b", re.I),
    "gradNorm": re.compile(r"\b(?:grad_norm|gradNorm)\s*[:=]\s*(" + number + ")", re.I),
    "vramUsedGb": re.compile(r"\bvram(?:_used_gb)?\s*[:=]\s*(" + number + r")\s*(?:Gi?B)?", re.I),
}
speed = re.compile(r"(\d+(?:\.\d+)?)\s*(it/s|s/it|step/s|steps/s)\b", re.I)

def finite_value(token):
    try:
        value = float(token)
        return value if math.isfinite(value) else None
    except (ValueError, TypeError):
        return None

def text_log_regex():
    patterns = settings.get("logRegex", {})
    return tuple(re.compile(pattern, re.ASCII | flag) if pattern else None
                 for pattern, flag in ((patterns.get("stepRegex"), 0), (patterns.get("lossRegex"), re.I)))

def script_progress(line, expressions):
    source = line[:2048]
    fields = {}
    def extract(match, index):
        return finite_value(match.group(index)) if match and match.lastindex and match.lastindex >= index else None
    step, loss = (pattern.search(source) if pattern else None for pattern in expressions)
    for key, value in (("step", extract(step, 1)), ("totalSteps", extract(step, 2))):
        if value is not None and 0 <= value < 2**53 and value.is_integer():
            fields[key] = int(value)
    value = extract(loss, 1)
    if value is not None and value >= 0:
        fields["loss"] = value
    for key, regex in text_fields.items():
        value = extract(regex.search(source), 1)
        if value is not None and value >= 0:
            if key != "epoch":
                fields[key] = value
            elif value.is_integer() and value < 2**53:
                fields[key] = int(value)
    throughput = speed.search(source)
    if throughput:
        fields["speedText"] = throughput.group(1) + " " + throughput.group(2)
    if re.search(r"CUDA out of memory|CUDA error:\s*out of memory|torch\.OutOfMemoryError", source, re.I):
        fields["oomDetected"] = True
    return fields

def safe_output_path(reference):
    if not isinstance(reference, str) or not reference or len(reference) > 2048 or "\\" in reference:
        return None
    name = Path(reference)
    if reference.startswith("/output/"):
        name = output / reference[len("/output/"):]
    elif reference.startswith("output/"):
        name = root / name
    elif not name.is_absolute():
        return None
    try:
        local = name.relative_to(output).parts
        if not local or any(part in (".", "..") or part.startswith(".") for part in local):
            return None
        if name.resolve() != name.absolute() or not name.is_file() or name.is_symlink() or name.stat().st_nlink != 1:
            return None
        return name
    except (OSError, ValueError, RuntimeError):
        return None

def output_label(file):
    return "/output/" + file.relative_to(output).as_posix()

def emit_event(event):
    def safe(value):
        if isinstance(value, str):
            return visible_line(value)
        if isinstance(value, list):
            return [safe(x) for x in value]
        if isinstance(value, dict):
            return {visible_line(key): safe(item) for key,item in value.items()}
        return value
    log_line(prefix + json.dumps(safe(event), allow_nan=False))`;
