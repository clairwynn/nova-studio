/** Runs in the isolated download process. Public destinations are checked again at connection time. */
export const RANGED_DOWNLOAD=String.raw`import concurrent.futures, ipaddress, re, socket, threading, urllib.parse
_original_resolve=socket.getaddrinfo
def public_addrs(*args,**kwargs):
    rows=_original_resolve(*args,**kwargs)
    for row in rows:
        addr=ipaddress.ip_address(row[4][0].split("%")[0])
        ip=getattr(addr,"ipv4_mapped",None) or addr
        if not ip.is_global or ip.is_multicast or ip.is_loopback or ip.is_link_local or ip.is_unspecified:
            raise OSError("禁止访问非公网地址")
    return rows
socket.getaddrinfo=public_addrs
def checked(url):
    u=urllib.parse.urlsplit(url)
    if u.scheme!="https" or not u.hostname or u.username or u.password or "\\" in url or any(ord(x)<32 for x in url):
        raise ValueError("禁止不安全的下载地址")
    if u.hostname.rstrip(".").endswith((".local",".internal","localhost")): raise ValueError("目标地址受限")
    return u
class Redirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,req,fp,code,msg,headers,newurl):
        checked(newurl)
        return super().redirect_request(req,fp,code,msg,headers,newurl)
urllib.request.install_opener(urllib.request.build_opener(urllib.request.ProxyHandler({}),Redirect()))
max_rate=float(os.environ.get("STELAXIS_MAX_MBPS","0"))*1048576
rate_lock=threading.Lock()
rate_start=time.monotonic()
received=0
def throttle(n):
    global received
    if max_rate<=0: return
    with rate_lock:
        received+=n
        wait=rate_start+received/max_rate-time.monotonic()
    if wait>0: time.sleep(wait)
def dl_url(url,out_path,tok,role,approx):
    endpoint=checked(url)
    task=next(t for t in tasks if t["partPath"]==out_path)
    kind=task.get("authKind")
    urls=[url]
    if tok:
        allowed={"hf":{"huggingface.co"},"modelscope":{"modelscope.cn"},"civitai":{"civitai.com","www.civitai.com"}}
        if kind=="hf" and endpoint.hostname=="hf-mirror.com":
            endpoint=endpoint._replace(netloc="huggingface.co")
            urls=[endpoint.geturl()]
        if endpoint.hostname not in allowed.get(kind,set()) or endpoint.port not in (None,443):
            raise RuntimeError("源站与鉴权信息不匹配")
    elif endpoint.hostname in ("huggingface.co","hf-mirror.com") and endpoint.port in (None,443):
        alternate="hf-mirror.com" if endpoint.hostname=="huggingface.co" else "huggingface.co"
        urls.append(endpoint._replace(netloc=alternate).geturl())
    ensure_parent_dir(out_path)
    chunk=12*1024**2
    key=hashlib.sha256((task["cacheKey"]+task["sha256"]+task["finalPath"]).encode()).hexdigest()
    folder=os.path.join(os.path.dirname(out_path),".stelaxis-parts-"+key)
    if os.path.islink(folder): raise RuntimeError("非法分片目录")
    os.makedirs(folder,mode=0o700,exist_ok=True)
    lock=threading.Lock()
    progress=[0,time.monotonic()]
    def update(n,total):
        with lock:
            progress[0]+=n
            emit(role,progress[0],max(total,progress[0]),progress[0]/max(0.01,time.monotonic()-progress[1]),"downloading")
    def segment(index,total,etag):
        begin=index*chunk
        end=begin+chunk-1 if not total else min(total-1,begin+chunk-1)
        file=os.path.join(folder,str(index)+".part")
        if os.path.islink(file) or os.path.exists(file) and (not os.path.isfile(file) or os.stat(file).st_nlink!=1):
            raise RuntimeError("无效分片路径")
        written=0
        if index>0 and total and (task["sha256"] or etag) and os.path.isfile(file):
            written=os.path.getsize(file)
            if written>end-begin+1: written=0
            if written: update(written,total)
            if written==end-begin+1: return total,etag
        for n,source in enumerate(urls):
            try:
                offset=begin+written
                headers={"Range":"bytes=%d-%d"%(offset,end),"Accept-Encoding":"identity"}
                if etag: headers["If-Range"]=etag
                req=urllib.request.Request(source,headers=headers)
                if tok: req.add_unredirected_header("Authorization","Bearer "+tok)
                with urllib.request.urlopen(req,timeout=60) as response:
                    hd=getattr(response,"headers",{})
                    mime=str(header_ci(hd,"Content-Type") or "").split(";",1)[0].strip().lower()
                    if mime in ("text/html","application/xhtml+xml") or (task["finalPath"].lower().endswith((".safetensors",".bin",".gguf",".ckpt",".pt",".pth",".onnx")) and mime in ("text/plain","application/json")):
                        raise RuntimeError("源站返回网页、登录内容或错误信息，拒绝作为权重")
                    length=header_ci(hd,"Content-Length")
                    expected=int(length) if length is not None and str(length).strip() else None
                    if expected is not None and expected<=0: raise RuntimeError("响应内容为空（Content-Length=0）")
                    bounds=header_ci(hd,"Content-Range")
                    tag=header_ci(hd,"ETag") or ""
                    if tag.startswith("W/"): tag=""
                    if bounds:
                        m=re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)",str(bounds).strip())
                        if not m or int(m[1])!=offset: raise RuntimeError("分片起点不匹配")
                        size=int(m[3])
                        if (total and size!=total) or int(m[2])!=min(size-1,end) or (etag and tag!=etag):
                            raise RuntimeError("分片身份或终点不匹配")
                        expected=int(m[2])-offset+1
                    elif index>0 or getattr(response,"status",200)==206:
                        raise RuntimeError("服务器未按范围返回内容")
                    else:
                        size=expected or 0
                        if written:
                            update(-written,size or approx);written=0
                    got=0
                    with open(file,"ab" if written else "wb") as stream:
                        for buf in iter(lambda:response.read(1024**2),b""):
                            if expected is not None and got+len(buf)>expected: raise RuntimeError("响应超过 Content-Length")
                            stream.write(buf); got+=len(buf);written+=len(buf)
                            throttle(len(buf));update(len(buf),size or approx)
                        stream.flush();os.fsync(stream.fileno())
                    if expected is not None and got!=expected: raise RuntimeError("下载截断，Content-Length 不一致")
                    if not written: raise RuntimeError("下载结果为空（0 字节）")
                    return (size if bounds else -written),tag
            except Exception as error:
                if n+1<len(urls):
                    if not task["sha256"] and not etag and written:
                        update(-written,total or approx);written=0
                    continue
                if isinstance(error,RuntimeError): raise
                raise RuntimeError("文件请求失败，已保留下载分片") from None
    try:
        length,tag=segment(0,0,"")
        count=(length+chunk-1)//chunk if length>0 else 1
        stamp=os.path.join(folder,"identity")
        ident=hashlib.sha256((str(length)+":"+tag).encode()).hexdigest()
        if os.path.islink(stamp) or os.path.exists(stamp) and os.stat(stamp).st_nlink!=1: raise RuntimeError("非法分片索引")
        if not os.path.isfile(stamp) or open(stamp,encoding="ascii").read(70)!=ident:
            for piece in os.listdir(folder):
                if re.fullmatch(r"[1-9]\d*\.part",piece): os.remove(os.path.join(folder,piece))
            with open(stamp,"w",encoding="ascii") as f: f.write(ident)
        if count>1:
            with concurrent.futures.ThreadPoolExecutor(max_workers=conc) as pool:
                for result in pool.map(lambda i:segment(i,length,tag),range(1,count)): pass
        rm_path(out_path)
        with open(out_path,"xb") as dest:
            for i in range(count):
                with open(os.path.join(folder,str(i)+".part"),"rb") as data: shutil.copyfileobj(data,dest,1048576)
        if os.path.getsize(out_path)!=abs(length): raise RuntimeError("下载截断")
        task["resumeFolder"]=folder
    except BaseException:
        emit(role,progress[0],approx,0,"failed")
        raise
def finish_parts(t):
    folder=t.get("resumeFolder")
    if not folder or os.path.islink(folder): return
    try:
        for name in os.listdir(folder):
            if name=="identity" or re.fullmatch(r"\d+\.part",name): os.remove(os.path.join(folder,name))
        os.rmdir(folder)
    except OSError: pass
`.trim().split('\n');
