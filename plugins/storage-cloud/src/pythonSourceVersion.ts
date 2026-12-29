/** Cache hits for mutable source references require a current upstream identity. */
export const PYTHON_SOURCE_VERSION=String.raw`
def pinned_task(t):
    return bool(t.get("sha256")) or (t.get("sourceType") in ("huggingface","modelscope") and
        bool(re.fullmatch(r"[a-fA-F0-9]{40,64}",str(t.get("revision") or ""))))
def model_identity(t,tok):
    if pinned_task(t): return ""
    raw=t.get("probeUrl")
    if not raw: return ""
    try:
        u=checked(raw)
        req=urllib.request.Request(raw,method="HEAD",headers={"Accept-Encoding":"identity"})
        if tok:
            official={"hf":{"huggingface.co"},"modelscope":{"modelscope.cn"},"civitai":{"civitai.com","www.civitai.com"}}
            if u.hostname not in official.get(t.get("authKind"),set()) or u.port not in (None,443): return ""
            req.add_unredirected_header("Authorization","Bearer "+tok)
        with urllib.request.urlopen(req,timeout=12) as res:
            hd=getattr(res,"headers",{})
            mime=str(header_ci(hd,"Content-Type") or "").split(";",1)[0].lower()
            if mime in ("text/html","application/xhtml+xml"): return ""
            commit=str(header_ci(hd,"X-Repo-Commit") or "")
            if re.fullmatch(r"[0-9a-fA-F]{40,64}",commit): return "commit:"+commit.lower()
            tag=str(header_ci(hd,"ETag") or "")
            if re.fullmatch(r'"[!-~]{1,256}"',tag): return "etag:"+hashlib.sha256((u.netloc+"\\0"+tag).encode()).hexdigest()
    except Exception: return ""
    return ""
`.trim().split('\n');
