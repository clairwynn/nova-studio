import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {PluginContext} from '@stelaxis/plugin-sdk';
import type {LaunchPlan} from './launchPlan.js';
import {resolveLocalLoraFile} from './localDesktopReader.js';
import {resolveWorkflowFilesAsync} from './localDesktopAsync.js';
import {digest} from './backup.js';
import type {PreparedDelivery} from './comfySelections.js';
import {commonPython,invoke,type Channel} from './remote.js';
import {indexModels,relative,type ModelDir} from './workflowInspection.js';

const publish=commonPython+String.raw`
root=home/('user/default/workflows' if args['workflow'] else 'models/'+args['folder'])
parts=args['name'].split('/')
if any(not part or part.startswith('.') for part in parts):raise ValueError('unsafe asset')
target=root.joinpath(*parts)
if target.resolve()!=target or not target.is_relative_to(root):raise ValueError('unsafe location')
def refuse():
    finish(dict(conflict='云端已有同名而内容不同的文件，请先保留原件并更名'))
    raise SystemExit()
source=Path(args['staging'])
incoming=Path('/content/.stelaxis/incoming')
if source.parent.parent!=incoming or source.resolve()!=source or source.name!=parts[-1]:raise ValueError('invalid staging')
if args['check']:
    if os.path.lexists(target):
        if not regular(target) or sha256(target)!=args['sha']:refuse()
        finish(dict(exists=True))
    else:
        source.parent.mkdir(mode=0o700,parents=True,exist_ok=False)
        if source.parent.resolve()!=source.parent:raise ValueError('staging link')
        finish(dict(exists=False))
    raise SystemExit()
if sha256(source)!=args['sha']:raise ValueError('digest')
target.parent.mkdir(parents=True,exist_ok=True)
try:os.link(source,target)
except FileExistsError:refuse()
source.unlink()
try:source.parent.rmdir()
except OSError:pass
if sha256(target)!=args['sha']:raise ValueError('changed')
finish(dict(exists=True))
`;
function roots(ctx:PluginContext){
  return {outputDir:ctx.settings.getCore<string>('outputDir','').trim()||path.join(ctx.appDataRoot,'output'),
    localLorasDir:ctx.settings.get<string>('comfyLocalLorasDir','').trim()};
}
export async function localChoices(ctx:PluginContext,names:string[],signal:AbortSignal){
  const items=[];
  for(const item of new Set(names)){
    const file=resolveLocalLoraFile(item,roots(ctx));
    if(!file)throw new Error('找不到选中的本机 LoRA');
    const stat=fs.lstatSync(file.fullPath);
    if(!stat.size||stat.nlink!==1||!stat.isFile())throw new Error('无法读取选中的本机 LoRA');
    items.push({label:item,approxBytes:stat.size,sha256:await digest(file.fullPath,signal)});
  }
  return items;
}
export async function syncLaunch(ctx:PluginContext,io:Channel,plan:LaunchPlan,delivery?:PreparedDelivery){
  const storage=ctx.registry.getStorageProvider();
  const schema=z.object({exists:z.boolean()});
  async function send(local:string,name:string,sha:string,workflow=false,folder:ModelDir='loras'){
    io.signal.throwIfAborted();
    const staging='/content/.stelaxis/incoming/'+randomUUID()+'/'+path.posix.basename(relative(name));
    const args={workflow,folder,sha,name:relative(name),staging};
    const checked=await invoke(io,'sync-check',publish,{...args,check:true},schema,600000);
    if(checked.exists)return;
    if(!workflow&&storage?.uploadLocalToSession){
      const sent=await storage.uploadLocalToSession({session:io.session,signal:io.signal,
        localPath:local,remoteTargetPath:staging,expectedSha256:sha});
      if(!sent.ok||sent.sha256!==sha)throw new Error('同步文件校验失败');
    }else await io.provider.uploadFile(io.session,local,staging,{signal:io.signal});
    await invoke(io,'sync-commit',publish,{...args,check:false},schema,600000);
  }
  const files=await resolveWorkflowFilesAsync(plan.folders.workflows,plan.report.workflowFiles);
  if(files.length!==plan.report.workflowFiles.length)throw new Error('工作流文件已变化');
  for(const f of files){
    const hash=plan.report.workflowHashes[f.relPath];
    if(!hash||hash!==await digest(f.fullPath,io.signal))throw new Error('体检后工作流已变化，请重新体检');
    await send(f.fullPath,f.relPath,hash,true);
  }
  const prefix='/content/ComfyUI/models/loras/';
  for(const item of plan.local){
    if(item.label===delivery?.relPath)continue;
    const file=resolveLocalLoraFile(item.label,roots(ctx));
    if(!file||!file.remotePath.startsWith(prefix))throw new Error('本机 LoRA 已变化');
    await send(file.fullPath,file.remotePath.slice(prefix.length),item.sha256);
  }
  if(plan.selectedModels.length){
    const models=await indexModels(plan.folders.root,false,io.signal);
    for(const model of plan.selectedModels){
      const current=models.get(model.id);
      if(!current||await digest(current.path,io.signal)!==model.sha256)throw new Error('已选本机模型内容变化');
      await send(current.path,model.file,model.sha256,false,model.folder);
    }
  }
  if(delivery){
    if(!delivery.remotePath.startsWith(prefix))throw new Error('无法定位交付的 LoRA');
    await send(delivery.localPath,delivery.remotePath.slice(prefix.length),delivery.sha256);
  }
}
