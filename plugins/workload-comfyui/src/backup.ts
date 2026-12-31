import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import type { PluginContext } from '@stelaxis/plugin-sdk';
import {commonPython,invoke,snapshotFile,type Channel,type RemoteFile} from './remote.js';
import {writeJsonAtomicUtf8} from './helpers.js';
import {relative} from './workflowInspection.js';

export const scanBackup=commonPython+String.raw`
import re,time
flows=home/'user/default/workflows'
out=Path(args['out'])
closing=args.get('closing',False)
def idle():
    if not closing:return
    q=local('queue')
    if not isinstance(q,dict) or q.get('queue_running')!=[] or q.get('queue_pending')!=[]:
        finish(dict(conflict='出图队列仍有任务，请完成后再停卡'))
        raise SystemExit()
idle()
def entries(root,suffix,known):
    result=[]
    if not root.exists():return result
    if root.resolve()!=root:raise ValueError('unsafe path')
    for folder,dirs,files in os.walk(root):
        dirs[:]=[d for d in dirs if not d.startswith(('.','_'))]
        for name in sorted(files):
            f=Path(folder)/name
            if name.startswith('.') or f.suffix.lower() not in suffix or not regular(f) or not f.stat().st_size:continue
            key=f.relative_to(root).as_posix()
            if not closing and root==out and key not in args['completed'] and time.time()-f.stat().st_mtime<3:continue
            tag=str(f.stat().st_mtime_ns)+'-'+str(f.stat().st_size)
            seen=known.get(key,{})
            if seen.get('tag')==tag and seen.get('sha256'):continue
            result.append(dict(info(f,key),tag=tag))
    return result
nodes=[]
node_dir=home/'custom_nodes'
if node_dir.is_dir() and node_dir.resolve()==node_dir:
    for node in sorted(node_dir.iterdir()):
        if not node.is_dir() or node.is_symlink() or node.name.startswith(('.','_')):continue
        origin=git(node,'remote','get-url','origin')
        origin=origin if re.fullmatch(r'https://[a-zA-Z0-9._/-]+',origin) else ''
        head=git(node,'rev-parse','HEAD')
        if not re.fullmatch('[0-9a-f]{40}',head):head=''
        status=git(node,'status','--porcelain','--untracked-files=no')
        nodes.append(dict(name=node.name,repo=origin,commit=head,revision=hashlib.sha256(status.encode()).hexdigest()))
payload=dict(workflows=entries(flows,{'.json'},{}),nodes=nodes,
    outputs=entries(out,{'.png','.jpg','.jpeg','.webp','.mp4','.webm'},args['seen']))
idle()
finish(payload)
`;
const file=snapshotFile.extend({tag:z.string().max(80)});
const node=z.object({name:z.string().min(1).max(200),repo:z.string().regex(/^(?:https:\/\/[a-zA-Z0-9._/-]+)?$/),
  commit:z.string().regex(/^(?:[a-f0-9]{40})?$/),revision:z.string().regex(/^[a-f0-9]{64}$/)});
const inventory=z.object({workflows:z.array(file),nodes:z.array(node),outputs:z.array(file)});
type Inventory=z.output<typeof inventory>;
type Backed={name:string;sha256:string;local:string;bytes:number;tag:string};
const stateSchema=z.object({
  baseline:z.boolean().optional(),workflows:z.record(z.string()),nodes:z.record(z.string()),outputs:z.array(file.extend({local:z.string()})),
});
export function differences(prior:Record<string,string>,actual:Record<string,string>){
  return [...new Set([...Object.keys(prior),...Object.keys(actual)])].filter(k=>actual[k]!==prior[k]).length;
}
export async function digest(file:string,signal?:AbortSignal){
  const h=createHash('sha256');
  for await(const chunk of fs.createReadStream(file,{signal}))h.update(chunk);
  return h.digest('hex');
}
export function safeUnder(root:string,rel:string){
  const base=path.resolve(root);
  if(path.parse(base).root===base)throw new Error('请指定独立目录');
  let full=base;
  for(const name of ['',...relative(rel).split('/')]){
    full=path.join(full,name);
    if(fs.lstatSync(full,{throwIfNoEntry:false})?.isSymbolicLink()||
      fs.existsSync(full)&&fs.realpathSync.native(full)!==full)throw new Error('输出目录不可包含联接');
  }
  return full;
}

export function backups(ctx:PluginContext,runId:string,io:Channel,out:string,outputRoot:string){
  if(!/^[a-zA-Z0-9_-]+$/.test(runId))throw new Error('实例标识无效');
  const stateFile=path.join(ctx.dataDir,'backups',runId+'.json');
  const output=safeUnder(outputRoot,'ComfyUI/'+runId);
  const state:z.output<typeof stateSchema>=fs.existsSync(stateFile)?
    stateSchema.parse(JSON.parse(fs.readFileSync(stateFile,'utf8'))):{nodes:{},workflows:{},outputs:[]};
  let hasBaseline=state.baseline===true||Object.keys(state.workflows).length>0||Object.keys(state.nodes).length>0;
  let dirtyWorkflows=0,dirtyNodes=0,busy:Promise<Inventory>|undefined;
  function announce(){
    ctx.events.emit({type:'comfyui.backup.status',runId,dirtyWorkflows,dirtyNodes});
  }
  function metadata(snapshot:Inventory){
    const workflows=Object.fromEntries(snapshot.workflows.map(w=>[w.name,w.sha256]));
    const nodes=Object.fromEntries(snapshot.nodes.map(n=>[n.name,JSON.stringify(n)]));
    if(!hasBaseline){
      writeJsonAtomicUtf8(stateFile,{...state,workflows,nodes,baseline:true});
      Object.assign(state,{workflows,nodes,baseline:true});
      hasBaseline=true;
    }
    dirtyWorkflows=differences(state.workflows,workflows);
    dirtyNodes=differences(state.nodes,nodes);announce();
    return {workflows,nodes};
  }
  async function copy(remotePath:string,file:RemoteFile,localPath:string,isOutput=false){
    io.signal.throwIfAborted();
    const storage=ctx.registry.getStorageProvider();
    if(isOutput&&storage?.returnFile){
      const received=await storage.returnFile({session:io.session,expected:{bytes:file.bytes,sha256:file.sha256},
        remotePath,localPath,signal:io.signal});
      if(received.bytes!==file.bytes||received.sha256!==file.sha256||
        safeUnder(output,path.relative(output,received.path))!==received.path)throw new Error('回传清单与云端不一致');
      return received.path;
    }
    fs.mkdirSync(path.dirname(localPath),{recursive:true});
    const temp=path.join(path.dirname(localPath),'.'+randomUUID()+'.part');
    try{
      await io.provider.downloadFile(io.session,remotePath,temp,{signal:io.signal});
      const st=fs.lstatSync(temp);
      if(!st.isFile()||st.nlink!==1||st.size!==file.bytes||await digest(temp,io.signal)!==file.sha256)
        throw new Error('回传文件校验失败');
      const ext=path.extname(localPath);
      for(let n=0;n<=9999;n++){
        io.signal.throwIfAborted();
        const dest=n?localPath.slice(0,-ext.length)+' ('+n+')'+ext:localPath;
        if(!fs.existsSync(dest)){fs.linkSync(temp,dest);return dest;}
      }
      throw new Error('同名文件过多');
    }finally{fs.rmSync(temp,{force:true});}
  }
  async function intact(entry:Backed){
    const local=safeUnder(output,entry.local);
    const stat=await fs.promises.lstat(local).catch((error:NodeJS.ErrnoException)=>{
      if(error.code==='ENOENT')return undefined;
      throw error;
    });
    return !!stat&&stat.isFile()&&stat.size===entry.bytes&&await digest(local,io.signal)===entry.sha256;
  }
  async function scan(completed:string[]=[],closing=false){
    const seen=Object.fromEntries(state.outputs.map(f=>[f.name,{tag:f.tag,sha256:f.sha256}]));
    // Regular refreshes remain incremental. Before releasing a VM, verify the local copies
    // and request any missing or replaced files again without overwriting the user's edits.
    const missing=new Set<string>();
    if(closing){
      for(const f of new Map(state.outputs.map(row=>[row.name,row])).values()){
        io.signal.throwIfAborted();
        if(!await intact(f)){missing.add(f.name);delete seen[f.name];}
      }
    }
    const data=await invoke(io,'backup-scan',scanBackup,{out,seen,completed,closing},inventory,270000);
    metadata(data);
    const backed=new Map(state.outputs.map(f=>[JSON.stringify([f.name,f.sha256]),f]));
    for(const f of data.outputs){
      if(!/\.(?:png|jpe?g|webp|mp4|webm)$/i.test(f.name))throw new Error('文件格式超出允许范围');
      const prior=backed.get(JSON.stringify([f.name,f.sha256]));
      if(prior&&(!closing||await intact(prior))){
        missing.delete(f.name);
        if(prior.tag!==f.tag){prior.tag=f.tag;writeJsonAtomicUtf8(stateFile,state);}
        continue;
      }
      const remote=out+'/'+relative(f.name),localPath=safeUnder(output,f.name);
      const dest=await copy(remote,f,localPath,true);
      const entry:Backed={...f,local:relative(path.relative(output,dest))};
      if(prior)Object.assign(prior,entry);
      else state.outputs.push(entry);
      missing.delete(f.name);
      writeJsonAtomicUtf8(stateFile,state);
      ctx.events.emit({type:'storage.artifact.changed'});
      ctx.events.emit({type:'comfyui.instance.changed',runId});
    }
    if(missing.size)throw new Error('有云端作品尚未完成回传，已保留会话');
    return data;
  }
  async function refresh(completed:string[]=[],closing=false){
    while(busy){
      const v=await busy;
      if(!closing&&!completed.length)return v;
    }
    busy=scan(completed,closing).finally(()=>{busy=undefined;});
    return busy;
  }
  async function backup(){
    const snapshot=await refresh();
    const folder=safeUnder(outputRoot,'Comfy-backup/'+runId+'/'+Date.now()+'-'+randomUUID().slice(0,8));
    fs.mkdirSync(folder,{recursive:true});
    for(const f of snapshot.workflows){
      if(!f.name.toLowerCase().endsWith('.json')||f.bytes>16*1024**2)throw new Error('工作流文件类型或大小异常');
      const dest=await copy('/content/ComfyUI/user/default/workflows/'+relative(f.name),f,safeUnder(folder,'workflows/'+f.name));
      JSON.parse(await fs.promises.readFile(dest,'utf8'));
    }
    writeJsonAtomicUtf8(path.join(folder,'nodes.json'),snapshot.nodes);
    const next=metadata(snapshot);
    writeJsonAtomicUtf8(stateFile,{...state,...next});
    Object.assign(state,next);metadata(snapshot);
    return {ok:true,folder,workflows:snapshot.workflows.length,nodes:snapshot.nodes.length};
  }
  const status=()=>({dirtyWorkflows,dirtyNodes,outputCount:state.outputs.length,recent:state.outputs.slice(-12).reverse()});
  function preview(hash:string){
    const item=state.outputs.find(x=>x.sha256===hash);
    if(!item)throw new Error('未找到已回传的文件');
    const file=safeUnder(output,item.local);
    if(!fs.lstatSync(file).isFile()||fs.statSync(file).size!==item.bytes)throw new Error('作品文件已变化');
    return file;
  }
  return {refresh,backup,status,preview};
}
export type Backups=ReturnType<typeof backups>;
