import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {RANGED_DOWNLOAD} from '../src/rangedDownload.js';

it('continues a public download on a mirror, rejects changed versions and never redirects tokens to a mirror',()=>{
  const python=String.raw`import os,time,hashlib,urllib.request,io,tempfile,sys,shutil
def audit(e,a):
    if e in ("socket.connect","socket.getaddrinfo"): raise AssertionError("network")
sys.addaudithook(audit)
def emit(*args): pass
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
    calls=[]
    tasks=[{"partPath":out,"authKind":"hf","cacheKey":"key","sha256":hashlib.sha256(payload).hexdigest(),"finalPath":"file"}]
    def get(req,timeout):
        start,end=map(int,req.get_header("Range").split("=")[1].split("-"))
        end=min(end,len(payload)-1)
        host=checked(req.full_url).hostname
        calls.append((host,start,end))
        if host=="hf-mirror.com": assert not req.get_header("Authorization")
        response=(Interrupted if start==0 else io.BytesIO)(payload[start:end+1])
        response.headers={"Content-Range":"bytes %d-%d/%d"%(start,end,len(payload)),"ETag":"changed" if change and start==12*1024**2 else "v1"}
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
    tasks=[{"partPath":out,"authKind":"hf","cacheKey":"key","sha256":"x","finalPath":"file"}]
    def no_call(*a,**k):raise AssertionError("unexpected request")
    urllib.request.urlopen=no_call
    for target in ("https://example.test/file","https://huggingface.co:8443/file"):
        try:dl_url(target,out,"fake","transformer",0)
        except RuntimeError as exc: assert "鉴权" in str(exc)
        else: raise AssertionError("wrong origin accepted")
with tempfile.TemporaryDirectory() as d: reject_bad_endpoint(d)
for token,changed in [("",False),("example",False),("",True)]:
    with tempfile.TemporaryDirectory() as d: simulate(d,token,changed)
print("ok")
`;
  const r=spawnSync('python',['-I','-B','-X','utf8','-'],{input:python,windowsHide:true,encoding:'utf8'});
  expect(r.status,r.stderr).toBe(0);
  expect(r.stdout.trim()).toBe('ok');
},60000);
