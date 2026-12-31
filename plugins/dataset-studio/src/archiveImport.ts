import { extractTar } from './tarExtract.js';
import { extractZip } from './zipExtract.js';
import type { ArchiveSource } from './archiveSource.js';

export const MAX_ARCHIVE_FILES=20_000;
export const MAX_ARCHIVE_BYTES=2*1024**3;

export function extractTarArchiveSafely(archive:ArchiveSource,_filename:string,dst:string,signal?:AbortSignal){
  return extractTar(archive,dst,MAX_ARCHIVE_BYTES,MAX_ARCHIVE_FILES,signal);
}
export function extractZipArchiveSafely(archive:ArchiveSource,dst:string,signal?:AbortSignal){
  return extractZip(archive,dst,MAX_ARCHIVE_BYTES,MAX_ARCHIVE_FILES,{signal});
}
