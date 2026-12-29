import { extractTar } from './tarExtract.js';
import { extractZip } from './zipExtract.js';

export const MAX_ARCHIVE_FILES=20_000;
export const MAX_ARCHIVE_BYTES=2*1024**3;

export function extractTarArchiveSafely(buf:Buffer,_filename:string,dst:string){
  return extractTar(buf,dst,MAX_ARCHIVE_BYTES,MAX_ARCHIVE_FILES);
}
export function extractZipArchiveSafely(buf:Buffer,dst:string){
  return extractZip(buf,dst,MAX_ARCHIVE_BYTES,MAX_ARCHIVE_FILES);
}
