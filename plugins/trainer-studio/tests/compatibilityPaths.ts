import path from 'node:path';

/** Non-discoverable v2 contract fixtures. Other names must exercise production plugins. */
export function compatibilityPath(root:string,id:string){
  const fixture=id==='engine-headless-lora'?'headless':id==='engine-custom-script'?'custom':undefined;
  return fixture?path.join(root,'training-engine','tests','compatibility',fixture):path.join(root,id);
}
export function manifestName(id:string){
  return ['engine-headless-lora','engine-custom-script'].includes(id)?'fixture.json':'stelaxis.plugin.json';
}
