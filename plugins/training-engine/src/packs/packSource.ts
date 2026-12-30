import path from 'node:path';
import type {ModelPackSource} from '@stelaxis/plugin-sdk';
import {ensureDirectory,readPackDirectory,readPlainFile} from './packFiles.js';
import {gitFailure,revisionSchema,type GitArchiveAdapter} from './packGit.js';
import type {ImportedSource} from './packIdentity.js';
import {readPackZip} from './packZip.js';
import {PackError} from './packSecurity.js';

export async function loadPackSource(source:ModelPackSource,git:GitArchiveAdapter):Promise<{files:Map<string,Buffer>;origin:ImportedSource}> {
    if (source.kind !== 'git') {
      const label = path.basename(source.pathOrUrl);
      const origin = { kind: source.kind, label };
      if (source.kind === 'local_dir') return { files: readPackDirectory(source.pathOrUrl), origin };
      ensureDirectory(path.dirname(source.pathOrUrl));
      return { files: await readPackZip(readPlainFile(source.pathOrUrl)), origin };
    }
    try {
      const url=source.pathOrUrl;
      const result=new URL(url).hostname==='huggingface.co'&&git.readFiles?
        await git.readFiles(url,source.ref):await git.readArchive(url,source.ref);
      const revision=revisionSchema.parse(result.revision);
      if(revisionSchema.safeParse(source.ref).success&&source.ref!.toLowerCase()!==revision)throw gitFailure();
      return {
        files:'files' in result?result.files:await readPackZip(result.archive),
        origin: { kind: 'git', label: source.pathOrUrl, ...(source.ref ? { ref: source.ref } : {}), revision },
      };
    } catch (error) {
      if (error instanceof PackError) throw error;
      throw gitFailure();
    }
}
