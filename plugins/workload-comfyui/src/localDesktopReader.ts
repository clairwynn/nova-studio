import fs from 'node:fs';
import path from 'node:path';
import { buildRemoteLoraPath, decodeStrictUtf8NoBom } from './helpers.js';

export const MAX_SCAN_DEPTH = 4;
export const MAX_SCAN_FILES = 500;
export const MAX_WORKFLOW_STAGE_BYTES = 50 * 1024 * 1024; // 50 MiB

export interface LocalWorkflowEntry {
  relPath: string;
  name: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface LocalLoraEntry {
  relPath: string;
  name: string;
  sizeBytes: number;
  sizeMb: number;
  source: 'output' | 'comfy_local';
  mtimeMs: number;
}

export interface ReadOnlyInstallationInfo {
  valid: boolean;
  basePath?: string;
  version?: string;
  entryCount?: number;
  entries?: {basePath?:string;version?:string}[];
  error?: string;
}

export interface LocalDesktopScanOptions {
  desktopExe?: string;
  workflowsDir?: string;
  outputDir?: string;
  localLorasDir?: string;
  /** Optional explicit path to installations.json (strictly read-only; never probes host user profile). */
  installationsJsonPath?: string;
}

export interface LocalDesktopScanResult {
  desktopExe: string;
  desktopExists: boolean;
  workflowsDir: string;
  workflows: LocalWorkflowEntry[];
  workflowCount: number;
  localLorasDir: string;
  loras: LocalLoraEntry[];
  installations: ReadOnlyInstallationInfo | null;
}

interface ScannedFile {
  relPath: string;
  fullPath: string;
  name: string;
  sizeBytes: number;
  mtimeMs: number;
}

function isPathInsideRoot(realRoot: string, candidateReal: string): boolean {
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normCand = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normCand.startsWith(prefix);
}

function safeRealDir(dirPath: string | undefined): string | null {
  const trimmed = dirPath?.trim();
  if (!trimmed) return null;
  try {
    return fs.statSync(trimmed).isDirectory() ? fs.realpathSync(trimmed) : null;
  } catch {
    return null;
  }
}

function walkReadOnlyFiles(rootDir: string, extensionLower: string): ScannedFile[] {
  const realRoot = safeRealDir(rootDir);
  if (!realRoot) return [];
  const results: ScannedFile[] = [];

  const visit = (currentDir: string, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH || results.length >= MAX_SCAN_FILES) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= MAX_SCAN_FILES) return;
      if (ent.name.startsWith('.')) continue;
      const full = path.join(currentDir, ent.name);
      let lst: fs.Stats;
      let realFull: string;
      try {
        lst = fs.lstatSync(full);
        if (lst.isSymbolicLink()) continue; // Isolate symlinks and Windows junctions
        realFull = fs.realpathSync(full);
      } catch { continue; }
      if (!isPathInsideRoot(realRoot, realFull)) continue;
      if (lst.isDirectory()) visit(realFull, depth + 1);
      else if (lst.isFile() && ent.name.toLowerCase().endsWith(extensionLower)) {
        const relPath = path.relative(realRoot, realFull).replace(/\\/g, '/');
        results.push({ relPath, fullPath: realFull, name: ent.name, sizeBytes: lst.size, mtimeMs: lst.mtimeMs });
      }
    }
  };
  visit(realRoot, 0);
  return results;
}

export function parseInstallationsJson(raw: Buffer): ReadOnlyInstallationInfo {
  const parsed = JSON.parse(decodeStrictUtf8NoBom(raw)) as unknown;
  const entries: { basePath?: string; version?: string }[] = [];
  const seen = new WeakSet<object>();
  function collect(value: unknown, depth = 0) {
    if (depth > 6 || value == null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) { for (const row of value) collect(row, depth + 1); return; }
    const rec = value as Record<string, unknown>;
    if (typeof rec.basePath === 'string' || typeof rec.version === 'string') {
      entries.push({
        basePath: typeof rec.basePath === 'string' ? rec.basePath : undefined,
        version: typeof rec.version === 'string' ? rec.version : undefined,
      });
      return;
    }
    for (const key of ['installations', 'entries', 'items', 'data']) if (rec[key]) collect(rec[key], depth + 1);
    for (const item of Object.values(rec)) if (item && typeof item === 'object' && 'basePath' in item) collect(item, depth + 1);
  }
  collect(parsed);
  if (entries.length || Array.isArray(parsed) || (typeof parsed === 'object' && parsed !== null)) {
    const preferred = entries.find((x) => x.basePath && path.isAbsolute(x.basePath)) ?? entries[0];
    return { valid: true, entryCount: entries.length, basePath: preferred?.basePath, version: preferred?.version, entries };
  }
  return { valid: false, error: 'installations.json 结构无效' };
}

export function readInstallationsJsonReadOnly(explicitPath: string): ReadOnlyInstallationInfo {
  const trimmed = explicitPath.trim();
  if (!trimmed) return { valid: false, error: '未指定 installations.json 路径' };
  try {
    const lst = fs.lstatSync(trimmed);
    if (lst.isSymbolicLink() || !lst.isFile()) return { valid: false, error: '目标路径不是常规文件（已跳过符号链接）' };
    return parseInstallationsJson(fs.readFileSync(trimmed));
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function scanLocalDesktopAssets(opts: LocalDesktopScanOptions): LocalDesktopScanResult {
  const desktopExe = opts.desktopExe?.trim() ?? '';
  let desktopExists = false;
  if (desktopExe) {
    try { const lst = fs.lstatSync(desktopExe); desktopExists = !lst.isSymbolicLink() && lst.isFile(); } catch { desktopExists = false; }
  }
  const workflowsDir = opts.workflowsDir?.trim() ?? '';
  const workflows: LocalWorkflowEntry[] = walkReadOnlyFiles(workflowsDir, '.json').map(({ relPath, name, sizeBytes, mtimeMs }) => ({
    relPath, name, sizeBytes, mtimeMs,
  }));
  const loras: LocalLoraEntry[] = [];
  const seen = new Set<string>();
  const outputReal = safeRealDir(opts.outputDir);
  if (outputReal) {
    for (const f of walkReadOnlyFiles(outputReal, '.safetensors')) {
      seen.add(f.relPath.toLowerCase());
      loras.push({
        relPath: f.relPath, name: f.name, sizeBytes: f.sizeBytes,
        sizeMb: Math.round((f.sizeBytes / (1024 * 1024)) * 10) / 10, source: 'output', mtimeMs: f.mtimeMs,
      });
    }
  }
  const localLorasDir = opts.localLorasDir?.trim() ?? '';
  const localLorasReal = safeRealDir(localLorasDir);
  if (localLorasReal && localLorasReal.toLowerCase() !== outputReal?.toLowerCase()) {
    for (const f of walkReadOnlyFiles(localLorasReal, '.safetensors')) {
      const prefixed = `local/${f.relPath}`;
      if (seen.has(prefixed.toLowerCase())) continue;
      seen.add(prefixed.toLowerCase());
      loras.push({
        relPath: prefixed, name: f.name, sizeBytes: f.sizeBytes,
        sizeMb: Math.round((f.sizeBytes / (1024 * 1024)) * 10) / 10, source: 'comfy_local', mtimeMs: f.mtimeMs,
      });
    }
  }
  const installations = opts.installationsJsonPath?.trim() ? readInstallationsJsonReadOnly(opts.installationsJsonPath) : null;
  return { desktopExe, desktopExists, workflowsDir, workflows, workflowCount: workflows.length, localLorasDir, loras, installations };
}

function resolveContainedFile(rootDir: string, relPath: string): string | null {
  const realRoot = safeRealDir(rootDir);
  if (!realRoot) return null;
  const segments = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.length === 0) return null;
  let current = realRoot;
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.startsWith('-')) return null;
    current = path.join(current, seg);
    try { if (fs.lstatSync(current).isSymbolicLink()) return null; } catch { return null; }
  }
  try {
    const lst = fs.lstatSync(current);
    if (!lst.isFile() || lst.isSymbolicLink()) return null;
    const realFile = fs.realpathSync(current);
    return isPathInsideRoot(realRoot, realFile) ? realFile : null;
  } catch { return null; }
}

export function resolveLocalLoraFile(
  relPath: string,
  roots: { outputDir?: string; localLorasDir?: string },
): { fullPath: string; source: 'output' | 'comfy_local'; remotePath: string } | null {
  if (!relPath.toLowerCase().endsWith('.safetensors')) return null;
  const remotePath = buildRemoteLoraPath(relPath);
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.startsWith('local/') && roots.localLorasDir) {
    const full = resolveContainedFile(roots.localLorasDir, normalized.slice('local/'.length));
    if (full) return { fullPath: full, source: 'comfy_local', remotePath };
  }
  if (roots.outputDir) {
    const full = resolveContainedFile(roots.outputDir, normalized);
    if (full) return { fullPath: full, source: 'output', remotePath };
  }
  if (roots.localLorasDir) {
    const full = resolveContainedFile(roots.localLorasDir, normalized);
    if (full) return { fullPath: full, source: 'comfy_local', remotePath };
  }
  return null;
}

export function resolveWorkflowFiles(
  workflowsDir: string,
  selected: boolean | string[] | undefined,
): { relPath: string; fullPath: string; sizeBytes: number }[] {
  if (!selected || (Array.isArray(selected) && selected.length === 0)) return [];
  const all = walkReadOnlyFiles(workflowsDir, '.json');
  const wanted = Array.isArray(selected) ? new Set(selected.map((s) => s.replace(/\\/g, '/').toLowerCase())) : null;
  const out: { relPath: string; fullPath: string; sizeBytes: number }[] = [];
  let totalBytes = 0;
  for (const item of all) {
    if (wanted && !wanted.has(item.relPath.toLowerCase())) continue;
    if (totalBytes + item.sizeBytes > MAX_WORKFLOW_STAGE_BYTES) continue;
    totalBytes += item.sizeBytes;
    out.push({ relPath: item.relPath, fullPath: item.fullPath, sizeBytes: item.sizeBytes });
  }
  return out;
}
