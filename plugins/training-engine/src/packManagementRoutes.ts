import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import type {PluginHttpRequest,PluginRouteDefinition} from '@stelaxis/plugin-sdk';
import {configTree} from './config/fields.js';
import {parseRawConfig} from './config/rawCodec.js';
import {ensureDirectory,readPlainFile} from './packs/packFiles.js';
import {PackError,PackIdSchema,parsePackSource,checkedText} from './packs/packSecurity.js';
import type {ModelPackStore} from './packs/packStore.js';
import type {TemplateStore} from './scriptMode/templateStore.js';
import {BUILTIN_TEMPLATES,UserTemplateSchema,type ScriptTemplate} from './scriptMode/builtinTemplates.js';

type Register=(method:PluginRouteDefinition['method'],path:string,handler:(req:PluginHttpRequest)=>unknown)=>void;
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const identity=z.object({sha256:digest,installationId:z.string().uuid()}).strict();
const approval=identity.extend({packId:PackIdSchema,accepted:z.literal(true)});
const choice=z.discriminatedUnion('action',[
  z.object({action:z.literal('stage'),source:z.unknown().optional()}).strict(),
  z.object({action:z.literal('commit'),candidateId:z.string().uuid(),approval}).strict(),
]);
const templateSchema=configTree.pipe(UserTemplateSchema);
const builtinIds=new Set<string>(BUILTIN_TEMPLATES.map(item=>item.id));

export function listManagedTemplates(folder:string){
  const templates:ScriptTemplate[]=BUILTIN_TEMPLATES.map(item=>structuredClone(item));
  const damagedTemplates:{id:string;path:string;message:string;removable:boolean}[]=[];
  if(!fs.lstatSync(folder,{throwIfNoEntry:false}))return {templates,damagedTemplates};
  ensureDirectory(folder);
  for(const item of fs.readdirSync(folder,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
    if(!item.name.endsWith('.json'))continue;
    const id=item.name.slice(0,-5),file=path.join(folder,item.name);
    const removable=PackIdSchema.safeParse(id).success&&!builtinIds.has(id)&&id.length<=64&&item.isFile()&&!item.isSymbolicLink();
    try{
      if(!removable)throw new Error('invalid template file');
      const template=templateSchema.parse(parseRawConfig(checkedText(readPlainFile(file,1024*1024)),'json'));
      if(template.id!==id)throw new Error('invalid template identity');
      templates.push({...template,isBuiltin:false,isSimulation:false});
    }catch{damagedTemplates.push({id,path:file,message:'脚本模板无法核对或格式损坏',removable});}
  }
  return {templates,damagedTemplates};
}

export function registerPackManagement(route:Register,packs:ModelPackStore,templates:TemplateStore,templateDir:string){
  route('GET','/model-packs',()=>packs.listCatalog());
  route('POST','/model-packs/import',async({body})=>({pack:await packs.importModelPack(parsePackSource(body))}));
  route('GET','/model-packs/check-updates',async()=>({updates:await packs.checkModelPackUpdates()}));
  route('GET','/model-packs/:id/review',({params})=>packs.reviewModelPack(PackIdSchema.parse(params.id)));
  route('POST','/model-packs/confirm',({body})=>packs.confirmModelPack(approval.parse(body)));
  route('POST','/model-packs/:id/revoke',({params,body})=>packs.revoke(PackIdSchema.parse(params.id),identity.parse(body)));
  route('GET','/model-packs/:id/file',({params,query})=>{
    const file=z.object({file:z.string().min(1).max(512),candidateId:z.string().uuid().optional()}).strict().parse(query);
    return packs.preview(PackIdSchema.parse(params.id),file.file,file.candidateId);
  });
  route('GET','/model-packs/:id/template',({params})=>{
    const file=packs.exportTemplate(PackIdSchema.parse(params.id));
    if(file.truncated)throw new PackError('PACK_TEMPLATE_SIZE','包内脚本模板超过 1 MiB',413);
    return {template:templateSchema.parse(parseRawConfig(file.text,'json'))};
  });
  route('POST','/model-packs/:id/upgrade',({params,body})=>{
    const id=PackIdSchema.parse(params.id),input=choice.parse(body);
    return input.action==='stage'?packs.stageUpgrade(id,input.source===undefined?undefined:parsePackSource(input.source)):
      packs.commitUpgrade(id,input.candidateId,input.approval);
  });
  route('DELETE','/model-packs/upgrade/:candidateId',({params})=>({ok:packs.discardUpgrade(z.string().uuid().parse(params.candidateId))}));
  route('POST','/model-packs/:id/isolate',({params,body})=>
    packs.isolateDamaged(PackIdSchema.parse(params.id),z.object({fingerprint:digest}).strict().parse(body).fingerprint));
  route('POST','/model-packs/:id/recover',({params,body})=>{
    const data=z.object({fingerprint:digest,source:z.unknown()}).strict().parse(body);
    return packs.recoverDamaged(PackIdSchema.parse(params.id),data.fingerprint,parsePackSource(data.source));
  });
  route('DELETE','/model-packs/:id',async({params})=>{
    if(!await packs.deleteModelPack(PackIdSchema.parse(params.id)))throw new PackError('PACK_NOT_FOUND','模型包不存在',404);
    return {ok:true};
  });
  route('GET','/script-templates',()=>listManagedTemplates(templateDir));
  route('POST','/script-templates',async({body})=>({template:await templates.save(body)}));
  route('DELETE','/script-templates/:id',async({params})=>{
    if(!await templates.remove(PackIdSchema.parse(params.id)))throw new PackError('TEMPLATE_NOT_FOUND','模板不存在',404);
    return {ok:true};
  });
}
