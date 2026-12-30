import {checkedText,isSafeRelative,PackError} from './packSecurity.js';

export function previewPackFile(contents:ReadonlyMap<string,Buffer>,file:string,limit=64*1024){
  if(!isSafeRelative(file))throw new PackError('PACK_PATH_INVALID','模型包文件路径无效');
  const source=contents.get(file);
  if(!source)throw new PackError('PACK_FILE_NOT_FOUND','模型包文件不存在',404);
  if(source.length<=limit)return {file,text:checkedText(source),truncated:false};
  const prefix=new TextDecoder('utf8').decode(source.subarray(0,limit));
  return {file,text:prefix.replace(/\uFFFD$/,''),truncated:true};
}
