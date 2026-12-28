import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CONTROL_CHAR_RE } from './fieldGuards.js';
import { isPlainRecord } from './requestSchemas.js';
const SMOKE_SEEN_FILENAME = 'smoke-seen-profiles.json';

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try { fs.renameSync(tmp, filePath); } catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
}

export function listSmokeSeenProfileIds(dataDir: string): string[] {
  const filePath = path.join(dataDir, SMOKE_SEEN_FILENAME);
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return [];
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    const arr = Array.isArray(raw) ? raw : isPlainRecord(raw) && Array.isArray(raw.profileIds) ? raw.profileIds : [];
    const seen = new Set<string>();
    for (const item of arr) if (typeof item === 'string' && item.trim() && !CONTROL_CHAR_RE.test(item)) seen.add(item.trim());
    return Array.from(seen);
  } catch { return []; }
}

export function markProfileSmokeSeen(dataDir: string, profileId: string): string[] {
  const cleanId = profileId.trim(), current = listSmokeSeenProfileIds(dataDir);
  if (!cleanId || CONTROL_CHAR_RE.test(cleanId) || current.includes(cleanId)) return current;
  const next = [...current, cleanId];
  writeJsonAtomic(path.join(dataDir, SMOKE_SEEN_FILENAME), next);
  return next;
}
