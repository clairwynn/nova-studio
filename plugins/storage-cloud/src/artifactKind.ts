import fs from 'node:fs/promises';
import path from 'node:path';
import type {ComfyInstallRequest} from '@stelaxis/plugin-sdk';

type Kind=Exclude<ComfyInstallRequest['kind'],'node'>;
const named:Record<string,Kind>={lora:'lora',loras:'lora',lycoris:'lora',adapter:'lora',
  vae:'vae',text_encoder:'text_encoder',text_encoders:'text_encoder',clip:'text_encoder',t5:'text_encoder',
  controlnet:'controlnet',checkpoints:'model',checkpoint:'model',base_model:'model',unet:'model',transformer:'model'};

export async function installKind(file:string,relative:string,config?:Record<string,unknown>):Promise<Kind>{
  for(const value of [config?.artifactType,config?.networkType,config?.trainingMode]){
    if(typeof value==='string'&&named[value.toLowerCase()])return named[value.toLowerCase()]!;
  }
  for(const part of path.dirname(relative).toLowerCase().split(/[\\/]/).reverse()){
    if(named[part])return named[part]!;
  }
  const basename=path.basename(file).toLowerCase().replace(/\.[^.]+$/,'');
  for(const [prefix,kind] of Object.entries(named)){
    if(basename===prefix||basename.startsWith(prefix+'-')||basename.startsWith(prefix+'_'))return kind;
  }
  if(!file.toLowerCase().endsWith('.safetensors'))return 'model';
  const handle=await fs.open(file,'r');
  try{
    const len=Buffer.alloc(8);
    if((await handle.read(len,0,8,0)).bytesRead!==8)return 'model';
    const count=len.readBigUInt64LE();
    const stat=await handle.stat();
    if(count<2n||count>64n*1024n*1024n||count>BigInt(stat.size-8))return 'model';
    const json=Buffer.alloc(Number(count));
    if((await handle.read(json,0,json.length,8)).bytesRead!==json.length)return 'model';
    const data:unknown=JSON.parse(json.toString('utf8'));
    if(!data||typeof data!=='object'||Array.isArray(data))return 'model';
    const names=Object.keys(data).filter(key=>key!=='__metadata__');
    if(names.some(key=>/(?:^|[._])(?:lora|lokr|loha)[._]/i.test(key)))return 'lora';
    if(names.some(key=>/(?:^|\.)(?:control_model|controlnet_cond_embedding|controlnet_down_blocks)\./i.test(key)))return 'controlnet';
    if(names.length&&names.every(key=>/^(?:(?:first_stage_model|vae)\.)?(?:encoder|decoder|quant_conv|post_quant_conv)\./i.test(key)))
      return 'vae';
    if(names.length&&names.every(key=>/^(?:text_model|text_encoder|transformer\.text_model|shared)\./i.test(key)))return 'text_encoder';
    return 'model';
  }catch{return 'model';}
  finally{await handle.close();}
}
