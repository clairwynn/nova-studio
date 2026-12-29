export interface ArchiveDocuments {
  count:number;
  examples:string[];
}
export interface ArchiveGroupPreview {
  title:string;
  name:string;
  media:number;
  files:number;
  captions:number;
  samples:string[];
  documents:ArchiveDocuments;
}
export interface ZipImportPreview {
  id:string;
  filename:string;
  name:string;
  groups:ArchiveGroupPreview[];
  shared:ArchiveDocuments;
}
