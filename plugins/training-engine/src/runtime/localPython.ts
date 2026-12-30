import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';

/** Resolve only absolute process PATH entries. Request payloads and project directories are ignored. */
export async function localPython():Promise<string | undefined> {
  const names = process.platform === 'win32' ? ['python.exe','python3.exe'] : ['python3','python'];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir) || path.resolve(dir) === process.cwd() ||
        (process.platform === 'win32' && (/^[/\\]{2}/.test(dir) || /[\\/]WindowsApps(?:[\\/]|$)/iu.test(dir)))) continue;
    for (const name of names) {
      try {
        const resolved = await fs.realpath(path.join(dir,name));
        if (!(await fs.stat(resolved)).isFile()) continue;
        await fs.access(resolved,constants.X_OK);
        return resolved;
      } catch { /* Continue to the next installed interpreter. */ }
    }
  }
  return undefined;
}
