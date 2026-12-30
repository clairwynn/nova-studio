import type {ModelPackMeta} from '@stelaxis/plugin-sdk';
import {BUILTIN_IDS} from './packSecurity.js';

export type InspectionFamily=(typeof BUILTIN_IDS)[number];
const isProfile=(name:string):name is InspectionFamily=>BUILTIN_IDS.some(id=>id===name);

export function capability(meta:ModelPackMeta) {
  const registered=meta.adapterFamily??(isProfile(meta.family)?meta.family:undefined);
  const execution=meta.execution??(meta.modality==='image'&&registered?'adapter':'catalog');
  const inspectionFamily=meta.modality==='image'&&execution!=='catalog'?registered:undefined;
  return {execution,inspectionFamily};
}

/** The formats covered by review and by a host-staged runtime pack. */
export function isPackSourceFile(file:string):boolean {
  return /\.(?:py|json|toml|ya?ml|md|txt|rst|csv)$/i.test(file)||/(?:^|\/)(?:LICENSE|NOTICE)$/i.test(file);
}
