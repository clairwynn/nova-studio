/** Stable model download segments in the isolated Python execution process. */
export const STABLE_RANGE=String.raw`
import contextlib
class TransferInterrupted(Exception): pass
class NoRangeIdentity(Exception): pass
class RangeIdentityChanged(Exception): pass
_part_leases={}
_download_slots=threading.BoundedSemaphore(conc)
def part_file_safe(p):
    return not os.path.lexists(p) or (os.path.isfile(p) and not os.path.islink(p) and os.stat(p).st_nlink==1)
def part_lease(folder):
    if folder in _part_leases: return
    if os.path.islink(folder): raise RuntimeError("非法分片目录")
    os.makedirs(folder,mode=0o700,exist_ok=True)
    token=folder+".lock"
    if not part_file_safe(token): raise RuntimeError("非法分片锁")
    handle=open(token,"a+b")
    try:
        if os.name=="posix":
            import fcntl
            fcntl.flock(handle.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)
        elif os.name=="nt":
            import msvcrt
            if not os.path.getsize(token): handle.write(b"\0");handle.flush()
            handle.seek(0);msvcrt.locking(handle.fileno(),msvcrt.LK_NBLCK,1)
        else: raise RuntimeError("当前环境不支持分片锁")
    except BaseException:
        handle.close()
        raise RuntimeError("该模型正在同一会话中下载")
    _part_leases[folder]=handle
def read_part_identity(file):
    if not part_file_safe(file): raise RuntimeError("非法分片索引")
    if not os.path.isfile(file) or os.path.getsize(file)>4096:return {}
    try:
        with open(file,encoding="utf-8") as stream: data=json.load(stream)
        return data if isinstance(data,dict) else {}
    except (ValueError,OSError):return {}
def store_part_identity(file,data):
    if not part_file_safe(file):raise RuntimeError("非法分片索引")
    temp=file+".next"
    if not part_file_safe(temp):raise RuntimeError("非法分片索引暂存")
    try:
        if os.path.exists(temp):os.unlink(temp)
        with open(temp,"x",encoding="utf-8") as stream:
            json.dump(data,stream,separators=(",",":"));stream.flush();os.fsync(stream.fileno())
        os.replace(temp,file)
    finally:
        if os.path.isfile(temp):os.unlink(temp)
def clear_model_parts(folder):
    for name in os.listdir(folder):
        if name in ("identity","identity.json","identity.json.next") or re.fullmatch(r"\d{1,9}\.part",name):
            file=os.path.join(folder,name)
            if not part_file_safe(file):raise RuntimeError("非法下载分片")
            os.unlink(file)
@contextlib.contextmanager
def download_response(url,start,end,tag,tok):
    headers={"Accept-Encoding":"identity"}
    if start is not None:headers["Range"]="bytes=%d-%d"%(start,end)
    if tag:headers["If-Range"]=tag
    req=urllib.request.Request(url,headers=headers)
    if tok:req.add_unredirected_header("Authorization","Bearer "+tok)
    with _download_slots:
        try:response=urllib.request.urlopen(req,timeout=60)
        except urllib.error.HTTPError as error:
            code=error.code
            error.close()
            if 500<=code<=599:raise TransferInterrupted("源站返回 HTTP "+str(code)) from None
            raise RuntimeError("源站返回 HTTP "+str(code)+"，没有更换镜像") from None
        except (OSError,TimeoutError,http.client.HTTPException):raise TransferInterrupted("源站连接中断") from None
        with response:yield response
def response_info(response,filename=""):
    hd=getattr(response,"headers",{})
    if str(header_ci(hd,"Content-Encoding") or "identity").strip().lower()!="identity":
        raise RuntimeError("源站未返回原始文件字节")
    mime=str(header_ci(hd,"Content-Type") or "").split(";",1)[0].strip().lower()
    weight=filename.lower().endswith((".safetensors",".bin",".gguf",".ckpt",".pt",".pth",".onnx"))
    if mime in ("text/html","application/xhtml+xml") or weight and mime in ("text/plain","application/json","text/xml","application/xml"):
        raise RuntimeError("源站返回网页、登录内容或错误信息，拒绝作为权重")
    raw=header_ci(hd,"Content-Length")
    try:length=int(raw) if raw is not None else None
    except (ValueError,TypeError):raise RuntimeError("源站文件字节数无效")
    if length is not None and length<=0:raise RuntimeError("响应内容为空（Content-Length=0）")
    tag=str(header_ci(hd,"ETag") or "")
    if not re.fullmatch(r'"[\x21\x23-\x7e]{1,256}"',tag):tag=""
    bounds=re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)",str(header_ci(hd,"Content-Range") or ""))
    status=getattr(response,"status",None)
    if status is not None and (status not in (200,206) or bool(bounds)!=(status==206)):
        raise RuntimeError("无效的分片响应")
    if header_ci(hd,"Content-Range") and not bounds:raise RuntimeError("无效的分片范围")
    return length,tag,bounds
def dl_url(url,out_path,tok,role,approx):
    endpoint=checked(url)
    t=next(task for task in tasks if task["partPath"]==out_path)
    kind,sha=t.get("authKind"),str(t.get("sha256",""))
    urls=[url]
    if tok:
        allowed={"hf":{"huggingface.co"},"modelscope":{"modelscope.cn"},"civitai":{"civitai.com","www.civitai.com"}}
        if kind=="hf" and endpoint.hostname=="hf-mirror.com":
            endpoint=endpoint._replace(netloc="huggingface.co");urls=[endpoint.geturl()]
        if endpoint.hostname not in allowed.get(kind,set()) or endpoint.port not in (None,443):
            raise RuntimeError("源站与鉴权信息不匹配")
    elif endpoint.hostname in ("huggingface.co","hf-mirror.com") and endpoint.port in (None,443):
        alt="hf-mirror.com" if endpoint.hostname=="huggingface.co" else "huggingface.co"
        urls.append(endpoint._replace(netloc=alt).geturl())
    key=t.get("cacheKey","")
    if not re.fullmatch(r"[0-9a-f]{64}",key):raise RuntimeError("非法分片缓存键")
    ensure_parent_dir(out_path)
    root=os.environ.get("STELAXIS_DL_PARTS_ROOT","")
    if not root or not os.path.isabs(root) or os.path.realpath(root)!=root:raise RuntimeError("分片根目录不可用")
    os.makedirs(root,mode=0o700,exist_ok=True)
    folder=os.path.join(root,key)
    part_lease(folder)
    if t.get("forceRefresh"):clear_model_parts(folder)
    t["resumeFolder"]=folder
    identity=os.path.join(folder,"identity.json")
    chunk=12*1024**2
    gate=threading.Lock()
    progress=[0,time.monotonic()]
    def update(amount,total,mode="segments"):
        with gate:
            progress[0]+=amount
            emit(role,progress[0],max(total,progress[0]),progress[0]/max(.01,time.monotonic()-progress[1]),"downloading",transfer_mode=mode)
    def part(index):return os.path.join(folder,str(index)+".part")
    def transfer(source,origin):
        old=read_part_identity(identity)
        size=old.get("size")
        if type(size) is not int or not 0<size<=16*1024**4:size=0
        same=old.get("origin")==origin
        stamp=old.get("tag","") if same and isinstance(old.get("tag"),str) else ""
        if old.get("sha")!=sha or not size or (not sha and (not same or not stamp)):
            clear_model_parts(folder);size=0;stamp=""
        def segment(index,total,tag,force_stream=False):
            begin=index*chunk;end=begin+chunk-1 if not total else min(begin+chunk-1,total-1)
            file=part(index)
            if not part_file_safe(file):raise RuntimeError("非法下载分片")
            written=os.path.getsize(file) if os.path.isfile(file) else 0
            if written<0 or written>end-begin+1:raise RangeIdentityChanged("分片大小异常")
            if written==end-begin+1:
                if index==0 and not sha:
                    with download_response(source,0,0,tag,tok) as response:
                        _,new,bounds=response_info(response,t["finalPath"])
                        if not bounds or list(map(int,bounds.groups()))!=[0,0,total] or new!=tag:
                            raise RangeIdentityChanged("源站文件已变化")
                update(written,total or approx);return total,tag
            start=begin+written
            with download_response(source,None if force_stream else start,end,tag,tok) as response:
                expected,new,bounds=response_info(response,t["finalPath"])
                if bounds and index==0 and not new and not sha and int(bounds[3])>chunk:
                    if force_stream:raise RuntimeError("缺少稳定的分片身份")
                    raise NoRangeIdentity()
                mode="segments"
                if bounds:
                    head,last,actual=map(int,bounds.groups())
                    if not 0<actual<=16*1024**4 or head!=start or last!=min(end,actual-1) or last<head or (total and actual!=total) or (tag and new!=tag):
                        raise RangeIdentityChanged("分片身份、起点或终点不匹配")
                    if expected is not None and expected!=last-head+1:raise RuntimeError("分片长度与范围不一致")
                    expected=last-head+1
                    if index==0:store_part_identity(identity,dict(size=actual,origin=origin,tag=new,sha=sha))
                elif index!=0:raise RangeIdentityChanged("服务器未按范围返回内容")
                else:
                    clear_model_parts(folder)
                    actual=expected or 0;written=0;mode="stream"
                    update(0,actual or approx,mode)
                received=0
                if written:update(written,actual or approx,mode)
                with open(file,"ab" if written else "wb") as stream:
                    while True:
                        try:buf=response.read(1024**2)
                        except (OSError,TimeoutError,urllib.error.URLError) as error:raise TransferInterrupted("读取分片中断") from None
                        except Exception as error:
                            if type(error).__name__=="IncompleteRead":raise TransferInterrupted("响应截断") from None
                            raise
                        if not buf:break
                        if expected is not None and received+len(buf)>expected:raise RuntimeError("响应超过 Content-Length")
                        stream.write(buf);received+=len(buf);throttle(len(buf));update(len(buf),actual or approx,mode)
                    stream.flush();os.fsync(stream.fileno())
                if expected is not None and received!=expected:raise TransferInterrupted("下载截断，Content-Length 不一致")
                if not received and not written:raise RuntimeError("下载结果为空（0 字节）")
                return (actual if bounds else -(received+written)),new
        try:length,tag=segment(0,size,stamp)
        except NoRangeIdentity:
            clear_model_parts(folder)
            length,tag=segment(0,0,"",True)
        count=(length+chunk-1)//chunk if length>0 else 1
        if count>1:
            with concurrent.futures.ThreadPoolExecutor(max_workers=conc) as pool:
                for _ in pool.map(lambda i:segment(i,length,tag),range(1,count)):pass
        rm_path(out_path)
        with open(out_path,"xb") as dest:
            for i in range(count):
                with open(part(i),"rb") as data:shutil.copyfileobj(data,dest,1048576)
        if os.path.getsize(out_path)!=abs(length):raise RuntimeError("下载截断")
    for i,source in enumerate(urls):
        endpoint=checked(source)
        origin=endpoint.netloc.lower()
        for attempt in range(2):
            progress[:]=[0,time.monotonic()]
            try:transfer(source,origin);return
            except RangeIdentityChanged as error:
                clear_model_parts(folder)
                if not attempt:continue
                raise RuntimeError(str(error)) from None
            except TransferInterrupted as error:
                if i+1==len(urls):
                    emit(role,progress[0],max(approx,progress[0]),0,"failed")
                    raise RuntimeError(str(error)+"，可用分片已保留") from None
                break
def finish_parts(t):
    folder=t.get("resumeFolder")
    if not folder or folder not in _part_leases or os.path.islink(folder):return
    try:clear_model_parts(folder);os.rmdir(folder)
    except OSError:pass
`.trim().split('\n');
