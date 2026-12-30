/** Cache hits for mutable source references require a current upstream identity. */
export const PYTHON_SOURCE_VERSION=String.raw`
def pinned_task(t):
    return bool(t.get("sha256")) or (t.get("sourceType") in ("huggingface","modelscope") and
        bool(re.fullmatch(r"[a-fA-F0-9]{40,64}",str(t.get("revision") or ""))))
def _strong_etag(val):
    s=str(val or "")
    return s if re.fullmatch(r'"[\x21\x23-\x7e]{1,256}"',s) else ""
def model_identity(t,tok):
    if pinned_task(t): return ""
    raw=t.get("probeUrl")
    if not raw: return ""
    try:
        import urllib.error
        u=checked(raw)
        if tok:
            official={"hf":{"huggingface.co"},"modelscope":{"modelscope.cn"},"civitai":{"civitai.com","www.civitai.com"}}
            if u.hostname not in official.get(t.get("authKind"),set()) or u.port not in (None,443): return ""
        def _send(method):
            hdr={"Accept-Encoding":"identity"}
            if method=="GET": hdr["Range"]="bytes=0-0"
            req=urllib.request.Request(raw,method=method,headers=hdr)
            req._hop_headers=[]
            if tok: req.add_unredirected_header("Authorization","Bearer "+tok)
            return req,urllib.request.urlopen(req,timeout=12)
        try: req,res=_send("HEAD")
        except urllib.error.HTTPError as err:
            code=err.code; err.close()
            if code not in (403,405): return ""
            req,res=_send("GET")
        with res:
            hd=getattr(res,"headers",{})
            mime=str(header_ci(hd,"Content-Type") or "").split(";",1)[0].lower()
            if mime in ("text/html","application/xhtml+xml"): return ""
            chain=[(u.netloc,hd)]+list(getattr(req,"_hop_headers",[]))
            for _,h in chain:
                commit=str(header_ci(h,"X-Repo-Commit") or "")
                if re.fullmatch(r"[0-9a-fA-F]{40,64}",commit): return "commit:"+commit.lower()
            for host,h in chain:
                tag=_strong_etag(header_ci(h,"X-Linked-Etag")) or _strong_etag(header_ci(h,"ETag"))
                if tag: return "etag:"+hashlib.sha256((host+"\0"+tag).encode()).hexdigest()
    except Exception: return ""
    return ""
`.trim().split('\n');
