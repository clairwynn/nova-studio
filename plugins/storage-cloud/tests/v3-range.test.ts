import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {RANGED_DOWNLOAD} from '../src/rangedDownload.js';

it('continues a public download on a mirror, rejects changed versions and never redirects tokens to a mirror',()=>{
  const python=String.raw`import os,time,hashlib,urllib.request,io,tempfile,sys,shutil,json
def audit(e,a):
    if e in ("socket.connect","socket.getaddrinfo"): raise AssertionError("network")
sys.addaudithook(audit)
modes=[]
def emit(*args,**kw): modes.append(kw.get("transfer_mode"))
def ensure_parent_dir(p): pass
def header_ci(headers,name): return headers.get(name)
def rm_path(p):
    if os.path.exists(p): os.remove(p)
conc=2
`+RANGED_DOWNLOAD.join('\n')+String.raw`
payload=b"a"*(12*1024**2)+b"last"
class Interrupted(io.BytesIO):
    def read(self,size):
        if self.tell()>0: raise OSError("connection lost")
        return super().read(size)
def simulate(folder,token,change):
    global tasks
    out=os.path.join(folder,"target")
    os.environ["STELAXIS_DL_PARTS_ROOT"]=os.path.join(folder,"parts")
    calls=[]
    tasks=[{"partPath":out,"authKind":"hf","cacheKey":"b"*64,"sha256":hashlib.sha256(payload).hexdigest(),"finalPath":"file"}]
    def get(req,timeout):
        start,end=map(int,req.get_header("Range").split("=")[1].split("-"))
        end=min(end,len(payload)-1)
        host=checked(req.full_url).hostname
        calls.append((host,start,end))
        if host=="hf-mirror.com":
            assert not req.get_header("Authorization")
            if len(calls)==2:assert not req.get_header("If-range")
        response=(Interrupted if start==0 else io.BytesIO)(payload[start:end+1])
        response.headers={"Content-Range":"bytes %d-%d/%d"%(start,end,len(payload)),"ETag":'"changed"' if change and start==12*1024**2 else '"v1"'}
        return response
    urllib.request.urlopen=get
    try:
        dl_url("https://huggingface.co/sample/data/resolve/main/a.bin",out,token,"transformer",0)
        assert not token and not change
        assert open(out,"rb").read()==payload
        assert calls[1][0]=="hf-mirror.com" and calls[1][1]==1024**2
        assert calls[2][1]==12*1024**2
    except RuntimeError:
        assert token or change
        assert not os.path.exists(out)
        if token: assert all(host=="huggingface.co" for host,_,_ in calls)
def reject_bad_endpoint(folder):
    global tasks
    out=os.path.join(folder,"target")
    os.environ["STELAXIS_DL_PARTS_ROOT"]=os.path.join(folder,"parts")
    tasks=[{"partPath":out,"authKind":"hf","cacheKey":"b"*64,"sha256":"x","finalPath":"file"}]
    def no_call(*a,**k):raise AssertionError("unexpected request")
    urllib.request.urlopen=no_call
    for target in ("https://example.test/file","https://huggingface.co:8443/file"):
        try:dl_url(target,out,"fake","transformer",0)
        except RuntimeError as exc: assert "鉴权" in str(exc)
        else: raise AssertionError("wrong origin accepted")
def across_targets(folder):
    global tasks
    root=os.path.join(folder,"parts")
    os.environ["STELAXIS_DL_PARTS_ROOT"]=root
    incoming="https://direct.example.test/weights.bin"
    data=b"f"*(1024**2)+b"final"
    digest=hashlib.sha256(data).hexdigest()
    def new(target):
        os.mkdir(os.path.dirname(target))
        return [{"partPath":target,"authKind":"none","cacheKey":"c"*64,"sha256":digest,"finalPath":"model.bin"}]
    attempts=[]
    interrupted=True
    def get(req,timeout):
        begin=int(req.get_header("Range").split("=")[1].split("-")[0])
        attempts.append((begin,req.get_header("If-range")))
        response=(Interrupted if interrupted else io.BytesIO)(data[begin:])
        response.headers={"Content-Range":"bytes %d-%d/%d"%(begin,len(data)-1,len(data)),
                          "Content-Length":str(len(data)-begin),"ETag":'"same"'}
        return response
    urllib.request.urlopen=get
    old=os.path.join(folder,"old","target")
    tasks=new(old)
    try:dl_url(incoming,old,None,"transformer",0)
    except RuntimeError:pass
    else:raise AssertionError("first transfer must fail")
    assert not os.path.exists(old)
    for lock in _part_leases.values():lock.close()
    _part_leases.clear()
    assert os.path.getsize(os.path.join(root,"c"*64,"0.part"))==1024**2
    interrupted=False
    final=os.path.join(folder,"new","target")
    tasks=new(final)
    dl_url(incoming,final,None,"transformer",0)
    assert attempts==[(0,None),(1024**2,'"same"')]
    with open(final,"rb") as stream:assert stream.read()==data
    finish_parts(tasks[0])
    assert not os.path.exists(os.path.join(root,"c"*64))
    for lock in _part_leases.values():lock.close()
    _part_leases.clear()
    with open(final,"rb") as stream:assert hashlib.sha256(stream.read()).hexdigest()==digest
def hard_errors(folder):
    global tasks
    os.environ["STELAXIS_DL_PARTS_ROOT"]=os.path.join(folder,"parts")
    out=os.path.join(folder,"target")
    tasks=[{"partPath":out,"authKind":"hf","cacheKey":"e"*64,"sha256":"","finalPath":"file.bin"}]
    attempts=[]
    url="https://huggingface.co/sample/data/resolve/main/a.bin"
    for code in (403,404):
        def get(req,timeout):
            attempts.append(checked(req.full_url).hostname)
            raise urllib.error.HTTPError(req.full_url,code,"forbidden",{},None)
        urllib.request.urlopen=get
        try:dl_url(url,out,None,"transformer",0)
        except RuntimeError as e:assert str(code) in str(e)
        else:raise AssertionError("HTTP error accepted")
    assert attempts==["huggingface.co","huggingface.co"]
    for status,header in [(200,{"Content-Range":"bytes 0-4/5"}),(206,{}),(200,{"Content-Encoding":"gzip"})]:
        def invalid(req,timeout):
            response=io.BytesIO(b"wrong")
            response.status=status;response.headers=header
            return response
        urllib.request.urlopen=invalid
        try:dl_url(url,out,None,"transformer",0)
        except RuntimeError:pass
        else:raise AssertionError("invalid range or encoded body accepted")
        assert not os.path.exists(out)
    parts=os.path.join(folder,"parts","e"*64)
    store_part_identity(os.path.join(parts,"identity.json"),dict(size=6,sha="aa",origin="huggingface.co",tag=""))
    with open(os.path.join(parts,"0.part"),"wb") as old:old.write(b"cached")
    tasks[0].update(forceRefresh=True,sha256="aa")
    def unrange(req,timeout):
        response=io.BytesIO(b"stream")
        response.headers={"Content-Length":"6","Content-Type":"application/octet-stream"}
        return response
    urllib.request.urlopen=unrange
    dl_url(url,out,None,"transformer",0)
    assert "stream" in modes
    with open(out,"rb") as stream:assert stream.read()==b"stream"
    for lock in _part_leases.values():lock.close()
    _part_leases.clear()
with tempfile.TemporaryDirectory() as d:across_targets(d)
with tempfile.TemporaryDirectory() as d:hard_errors(d)
with tempfile.TemporaryDirectory() as d: reject_bad_endpoint(d)
for token,changed in [("",False),("example",False),("",True)]:
    with tempfile.TemporaryDirectory() as d:
        try:simulate(d,token,changed)
        finally:
            for lock in _part_leases.values():lock.close()
            _part_leases.clear()
print("ok")
`;
  const r=spawnSync('python',['-I','-B','-X','utf8','-'],{input:python,windowsHide:true,encoding:'utf8'});
  expect(r.status,r.stderr).toBe(0);
  expect(r.stdout.trim()).toBe('ok');
},60000);
