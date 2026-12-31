import type {DatasetMedia,PluginClientHost} from '@stelaxis/plugin-sdk';
import type {DatasetListEntry} from './useDatasetDeletion.js';
export type MediaRow=DatasetMedia&{mediaRevision?:string;captionError?:string;captionErrorCode?:string;rangeError?:string};
export type Album=DatasetListEntry&{
  needsReview?:boolean;count?:number;cover?:string;coverRevision?:string;kinds?:DatasetMedia['kind'][];unreadable?:boolean;
};
export interface Stats {
  total:number;dominantResolution:string|null;missing:number;empty:number;unpaired:number;readonly:number;
  corrupted:number;small:number;transparent:number;frequencies:[string,number][];
}
export interface Details {
  dataset:Album;summary:Stats;references?:string[];undoAvailable:boolean;removed:{id:string;titles:string[];created:number}[];
}
export interface Duplicate {id:string;kind:'exact'|'near';files:string[];keepSuggestion:string;}
export interface Tools { tagger?:string;collector?:string;training:boolean; }
export interface AlbumPort {
  host:PluginClientHost;api:string;datasetId:string;tools:Tools;
  media:(file:string)=>string;
  thumb:(file:string,version?:string)=>string;
  references:string[];
  save:<T>(route:string,data:unknown,method?:'PUT'|'POST')=>Promise<T>;
  saveCaption:(row:MediaRow,caption:string)=>Promise<void>;
  refresh:()=>Promise<void>;
}
export const labels={image:'图片',video:'视频',pair:'配对'};
export function humanSize(bytes:number){
  if(bytes<1024)return bytes+' B';
  const n=Math.min(3,Math.floor(Math.log(bytes)/Math.log(1024)));
  return (bytes/1024**n).toFixed(1)+' '+['B','KB','MB','GB'][n];
}
export function itemKey(f:string){
  const data=new TextEncoder().encode(f);
  return '~'+btoa(String.fromCharCode(...data)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
export function errorText(e:unknown){return e instanceof Error?e.message:'请重试';}
