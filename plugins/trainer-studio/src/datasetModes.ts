import type { ModelPackMeta } from '@stelaxis/plugin-sdk';

export type DatasetModality='image'|'video'|'pair'|'mixed';

export function mediaPackIssue(pack?:ModelPackMeta) {
  if (!pack) return '';
  if (pack.execution==='catalog') return '资料包仅供浏览，请在训练参数页选择可执行模型包';
  if (pack.modality!=='video' && pack.modality!=='edit') return '';
  if (pack.isBuiltin!==false || pack.execution!=='adapter' || pack.adapterFamily || pack.inspectionFamily ||
      ['krea2','moss_image','anima'].some(id=>id===pack.id||id===pack.family) ||
      !('datasetAdapter' in pack) || pack.datasetAdapter!=='media-v1') {
    return '当前模型包尚未支持'+(pack.modality==='video'?'视频':'配对')+'训练，请选择声明 media-v1 的外装适配器';
  }
  return pack.trust==='approved'?'':'请在模型包管理页核对并批准外装适配器';
}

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
