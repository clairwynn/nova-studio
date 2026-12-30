import { shQuote } from '../policy.js';
import type { Stage } from './stageFiles.js';

export const verifyModelLayout=String.raw`import base64,json,struct,sys
from pathlib import Path,PurePosixPath
root=Path(sys.argv[1])
if root.is_symlink() or not root.is_dir() or root.resolve()!=root:raise ValueError("invalid model root")
files=json.loads(base64.b64decode(sys.argv[2],validate=True))
known={v[0]:v[1] for v in files}
def open_file(name):
    file=root/name
    if not file.is_file() or file.is_symlink() or file.resolve()!=file or file.stat().st_size!=known[name]:
        raise ValueError("model file changed")
    return file.open("rb")
def check_header(name):
    with open_file(name) as f:
        prefix=f.read(8)
        if len(prefix)!=8:raise ValueError("missing tensor header")
        size=struct.unpack("<Q",prefix)[0]
        if not 2<=size<=64*1024**2 or 8+size>known[name]:raise ValueError("invalid tensor header size")
        content=f.read(size)
        if len(content)!=size:raise ValueError("truncated header")
    descriptors=json.loads(content)
    if not isinstance(descriptors,dict):raise ValueError("invalid tensor descriptors")
    data_bytes=known[name]-8-size
    tensors=0
    for key,item in descriptors.items():
        if key=="__metadata__":continue
        if not isinstance(item,dict) or not isinstance(item.get("dtype"),str) or not isinstance(item.get("shape"),list):
            raise ValueError("invalid tensor descriptor")
        offsets=item.get("data_offsets")
        if not isinstance(offsets,list) or len(offsets)!=2 or any(type(n) is not int for n in offsets) or not 0<=offsets[0]<=offsets[1]<=data_bytes:
            raise ValueError("invalid tensor offsets")
        tensors+=1
    if not tensors:raise ValueError("missing tensors")
for name in known:
    if name.lower().endswith(".safetensors"):
        check_header(name)
    if name.lower().endswith(".safetensors.index.json"):
        if known[name]>16*1024**2:raise ValueError("oversized shard index")
        with open_file(name) as f: index=json.load(f)
        mapping=index.get("weight_map") if isinstance(index,dict) else None
        if not isinstance(mapping,dict) or not mapping:raise ValueError("empty shard index")
        parent=PurePosixPath(name).parent
        for item in set(mapping.values()):
            if not isinstance(item,str) or "\\" in item or any(not part or part.startswith(".") for part in item.split("/")):
                raise ValueError("unsafe shard reference")
            if not item.lower().endswith(".safetensors") or (parent/item).as_posix() not in known:
                raise ValueError("missing verified shard")
print("STELAXIS_MODEL_LAYOUT_OK")`;

export async function verifyPublishedCloudLayout(stage:Stage,files:readonly {relative:string;bytes:number}[]){
  const headers=files.filter(item=>/\.safetensors(?:\.index\.json)?$/iu.test(item.relative));
  if(!headers.length)return;
  const payload=Buffer.from(JSON.stringify(headers.map(f=>[f.relative,f.bytes]))).toString('base64');
  if(payload.length>80_000)throw new Error('云端模型分片清单超出核验上限');
  const {ctrl,job,remote,session}=stage;
  const signal=ctrl.abort.signal;
  const command='python3 -I -B -c '+[verifyModelLayout,remote.remoteRunDir+'/models',payload].map(shQuote).join(' ');
  const result=await job.target.provider.exec(session,command,{signal,timeoutMs:180_000});
  signal.throwIfAborted();
  if(!result.ok||result.exitCode!==0||result.stdout.trim()!=='STELAXIS_MODEL_LAYOUT_OK'){
    throw new Error('云端模型文件头或分片索引校验未通过');
  }
}
