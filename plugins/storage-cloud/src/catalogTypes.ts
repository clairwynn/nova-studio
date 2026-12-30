export type CatalogSource='hf'|'modelscope'|'civitai';
export type CatalogKind='base'|'lora'|'vae'|'te';
export type CatalogRole='transformer'|'lora'|'vae'|'text_encoder'|'tokenizer'|'scheduler';
export interface CatalogModel {
  source:CatalogSource; repo:string; name:string; requiresAuth:boolean; kind?:CatalogKind; revision?:string;
}
export interface CatalogFile {
  path:string; bytes?:number; sha256?:string; sourceUrl?:string; requiresAuth:boolean; fileId?:string;
  precision?:string; precisionSource?:'filename'|'catalog'|'header'; role?:CatalogRole;
}
export interface CatalogBranch {name:string;commit?:string;}
export interface CatalogFolder {name:string;path:string;folders:CatalogFolder[];files:CatalogFile[];}
export interface CatalogFiles {
  source:CatalogSource;repo:string;revision:string;commit?:string;requiresAuth:boolean;
  branches:CatalogBranch[];files:CatalogFile[];tree:CatalogFolder;
}
export type CatalogSearch={source:CatalogSource;q:string;kind?:CatalogKind;limit:number;auth?:boolean};
export type CatalogQuery={source:CatalogSource;repo:string;revision?:string;auth?:boolean;strict?:boolean};
export interface HeaderReport {
  architecture:'weights'|'adapter'|'gguf'|'sharded';
  tensors?:number; layers?:number; precision?:string;
  precisionBreakdown?:{dtype:string;tensors:number;bytes:number}[];
  shards?:string[];
}
