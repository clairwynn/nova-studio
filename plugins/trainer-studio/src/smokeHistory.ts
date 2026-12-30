import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CONTROL_CHAR_RE } from './fieldGuards.js';
import { isPlainRecord } from './requestSchemas.js';
const SMOKE_SEEN_FILENAME = 'smoke-seen-profiles.json';

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  await fs.promises.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try { await fs.promises.rename(tmp, filePath); }
  catch (err) { await fs.promises.rm(tmp, { force: true }).catch(() => {}); throw err; }
}

export async function listSmokeSeenProfileIds(dataDir: string): Promise<string[]> {
  const filePath = path.join(dataDir, SMOKE_SEEN_FILENAME);
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return [];
    const raw = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as unknown;
    const arr = Array.isArray(raw) ? raw : isPlainRecord(raw) && Array.isArray(raw.profileIds) ? raw.profileIds : [];
    const seen = new Set<string>();
    for (const item of arr) if (typeof item === 'string' && item.trim() && !CONTROL_CHAR_RE.test(item)) seen.add(item.trim());
    return Array.from(seen);
  } catch { return []; }
}

export async function markProfileSmokeSeen(dataDir: string, profileId: string): Promise<string[]> {
  const cleanId = profileId.trim(), current = await listSmokeSeenProfileIds(dataDir);
  if (!cleanId || CONTROL_CHAR_RE.test(cleanId) || current.includes(cleanId)) return current;
  const next = [...current, cleanId];
  await writeJsonAtomic(path.join(dataDir, SMOKE_SEEN_FILENAME), next);
  return next;
}
