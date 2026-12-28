import type {ComputeProvider,ComputeSession} from '@stelaxis/plugin-sdk';
import {z} from 'zod';

export type Channel={provider:ComputeProvider;session:ComputeSession;signal:AbortSignal};
export const sha=z.string().regex(/^[a-f0-9]{64}$/);
export const snapshotFile=z.object({name:z.string().trim().min(1).max(500),bytes:z.number().int().positive(),sha256:sha});
export type RemoteFile=z.infer<typeof snapshotFile>;
export async function invoke<T>(io:Channel,label:string,program:string,input:unknown,schema:z.ZodType<T>,timeoutMs=90000){
  io.signal.throwIfAborted();
  const arg=Buffer.from(JSON.stringify(input)).toString('base64');
  const full="import base64,sys,json,os\nfrom pathlib import Path\nargs=json.loads(base64.b64decode(sys.argv[1]))\n"+
    'def finish(data): print("STELAXIS_COMFY:"+json.dumps(data,separators=(",",":")),flush=True)\n'+program;
  const script="# stelaxis-comfy "+label+"\npython3 -I -B - "+arg+" <<'STELAXIS_COMFY_PY'\n"+full+"\nSTELAXIS_COMFY_PY\n";
  const response=await io.provider.exec(io.session,script,{signal:io.signal,timeoutMs});
  io.signal.throwIfAborted();
  const result=response.stdout.split(/\r?\n/).findLast(s=>s.startsWith('STELAXIS_COMFY:'));
  if(!response.ok||response.exitCode!==0||!result)throw new Error('云端操作未完成 · '+label);
  const raw:unknown=JSON.parse(result.slice('STELAXIS_COMFY:'.length));
  const fault=z.object({conflict:z.string().max(640)}).safeParse(raw);
  if(fault.success)throw new Error('环境冲突 · '+fault.data.conflict);
  const parsed=schema.safeParse(raw);
  if(!parsed.success)throw new Error('云端回执格式不正确 · '+label);
  return parsed.data;
}

export const commonPython=String.raw`
import hashlib,subprocess,shutil,urllib.request
home=Path('/content/ComfyUI')
def regular(f):
    return f.is_file() and not f.is_symlink() and f.resolve()==f and f.stat().st_nlink==1
def sha256(f):
    if not regular(f):raise ValueError("file")
    h=hashlib.sha256()
    with f.open('rb') as stream:
        for data in iter(lambda:stream.read(1024**2),b''):h.update(data)
    return h.hexdigest()
def info(f,name):
    a=f.stat()
    value=sha256(f)
    b=f.stat()
    if a.st_size!=b.st_size or a.st_mtime_ns!=b.st_mtime_ns:raise ValueError("changed")
    return dict(name=name,bytes=b.st_size,sha256=value)
def git(folder,*args):
    try:
        return subprocess.check_output(['git','-C',str(folder),*args],stderr=subprocess.DEVNULL,timeout=10,text=True).strip()
    except (OSError,subprocess.SubprocessError):return ''
def local(endpoint):
    class LocalOnly(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args,**kwargs):raise ValueError('redirect')
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),LocalOnly())
    with opener.open('http://127.0.0.1:8188/'+endpoint,timeout=5) as r:
        if not r.url.startswith('http://127.0.0.1:8188/'):raise ValueError("redirect")
        return json.loads(r.read(16*1024**2))
`;
export const inspectPython=commonPython+String.raw`
stats={}
try:stats=local('system_stats')
except Exception:pass
devices=stats.get('devices',[]) if isinstance(stats,dict) else []
result=dict(available=shutil.disk_usage('/content').free,alive=bool(stats),vram=None,nodes=[],files=[])
if devices:
    dev=devices[0]
    if 'vram_total' in dev and 'vram_free' in dev:result['vram']=max(0,int(dev['vram_total'])-int(dev['vram_free']))
if args.get('inventory'):
    if stats:
        try:result['nodes']=list(local('object_info'))[:24000]
        except Exception:pass
    base=home/'models'
    if base.is_dir() and base.resolve()==base:
        for folder in ('checkpoints','diffusion_models','controlnet','text_encoders','loras','vae'):
            for directory,dirs,files in os.walk(base/folder):
                for file in files:
                    f=Path(directory)/file
                    if regular(f) and f.stat().st_size>0:result['files'].append(f.relative_to(base).as_posix())
finish(result)
`;
export const readRemote=(io:Channel,inventory=false)=>invoke(io,'inspect',inspectPython,{inventory},
  z.object({available:z.number().int().min(0),alive:z.boolean(),vram:z.number().min(0).nullable(),nodes:z.array(z.string()),files:z.array(z.string())}));
export const gb=1024**3;
export function diskPlan(assets:{approxBytes?:number;label:string}[],nodeCount:number,available?:number,
  snapshotBytes?:number,installed=false){
  const environment=installed?0:6*gb;
  const nodes=installed?0:snapshotBytes??nodeCount*384*1024**2;
  const unknown=assets.filter(a=>!Number.isSafeInteger(a.approxBytes)||!a.approxBytes||a.approxBytes<0).map(a=>a.label);
  const models=assets.reduce((n,a)=>n+(a.approxBytes&&a.approxBytes>0&&Number.isSafeInteger(a.approxBytes)?a.approxBytes:0),0);
  const reserve=6*gb,minimum=Math.ceil((environment+nodes+models)*1.2)+reserve;
  return {environment,nodes,models,reserve,minimum,available:available??null,unknown,
    shortage:available===undefined?null:Math.max(0,minimum-available)};
}
export function checkDisk(plan:ReturnType<typeof diskPlan>){
  if(plan.shortage===null)throw new Error('尚未核实云端可用空间');
  if(plan.shortage>0)throw new Error('云端空间不足，差 '+(plan.shortage/gb).toFixed(2)+' GiB，已保留会话');
}
export const level=(available:number)=>available<4*gb?'critical':available<10*gb?'warning':'normal';
