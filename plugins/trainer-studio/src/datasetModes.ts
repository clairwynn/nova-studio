export type DatasetModality='image'|'video'|'pair'|'mixed';

export function datasetModality(value:unknown):DatasetModality|undefined{
  if(value==='edit')return 'pair';
  if(value==='image'||value==='video'||value==='pair'||value==='mixed')return value;
  return undefined;
}

export function mediaModality(items:readonly {kind?:string}[]){
  const modes=new Set(items.map(item=>datasetModality(item.kind)).filter(kind=>kind!==undefined));
  return modes.size>1?'mixed':modes.values().next().value;
}

export function modalityProblem(kind:DatasetModality|undefined){
  if(kind==='video')return '当前训练传输只支持单张静态图片，数据集含视频';
  if(kind==='pair')return '当前训练传输只支持单张静态图片，数据集含配对素材';
  if(kind==='mixed')return '当前训练传输只支持同类静态图片，数据集混有其他模态';
  return '';
}
