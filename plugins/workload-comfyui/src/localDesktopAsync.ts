import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_SCAN_DEPTH,
  MAX_SCAN_FILES,
  MAX_WORKFLOW_STAGE_BYTES,
  parseInstallationsJson,
  type LocalDesktopScanOptions,
  type LocalDesktopScanResult,
  type LocalLoraEntry,
  type LocalWorkflowEntry,
  type ReadOnlyInstallationInfo,
} from './localDesktopReader.js';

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

async function safeRealDirAsync(dirPath: string | undefined): Promise<string | null> {
  const trimmed = dirPath?.trim();
  if (!trimmed) return null;
  try {
    const st = await fs.promises.stat(trimmed);
    return st.isDirectory() ? await fs.promises.realpath(trimmed) : null;
  } catch {
    return null;
  }
}

async function walkReadOnlyFilesAsync(rootDir: string, extensionLower: string): Promise<ScannedFile[]> {
  const realRoot = await safeRealDirAsync(rootDir);
  if (!realRoot) return [];
  const results: ScannedFile[] = [];

  const visit = async (currentDir: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH || results.length >= MAX_SCAN_FILES) return;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(currentDir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= MAX_SCAN_FILES) return;
      if (ent.name.startsWith('.')) continue;
      const full = path.join(currentDir, ent.name);
      let lst: fs.Stats;
      let realFull: string;
      try {
        lst = await fs.promises.lstat(full);
        if (lst.isSymbolicLink()) continue; // Isolate symlinks and Windows junctions
        realFull = await fs.promises.realpath(full);
      } catch { continue; }
      if (!isPathInsideRoot(realRoot, realFull)) continue;
      if (lst.isDirectory()) await visit(realFull, depth + 1);
      else if (lst.isFile() && ent.name.toLowerCase().endsWith(extensionLower)) {
        const relPath = path.relative(realRoot, realFull).replace(/\\/g, '/');
        results.push({ relPath, fullPath: realFull, name: ent.name, sizeBytes: lst.size, mtimeMs: lst.mtimeMs });
      }
    }
  };
  await visit(realRoot, 0);
  return results;
}

export async function readInstallationsJsonReadOnlyAsync(explicitPath: string): Promise<ReadOnlyInstallationInfo> {
  const trimmed = explicitPath.trim();
  if (!trimmed) return { valid: false, error: '未指定 installations.json 路径' };
  try {
    const lst = await fs.promises.lstat(trimmed);
    if (lst.isSymbolicLink() || !lst.isFile()) return { valid: false, error: '目标路径不是常规文件（已跳过符号链接）' };
    return parseInstallationsJson(await fs.promises.readFile(trimmed));
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function scanLocalDesktopAssetsAsync(opts: LocalDesktopScanOptions): Promise<LocalDesktopScanResult> {
  const desktopExe = opts.desktopExe?.trim() ?? '';
  let desktopExists = false;
  if (desktopExe) {
    try {
      const lst = await fs.promises.lstat(desktopExe);
      desktopExists = !lst.isSymbolicLink() && lst.isFile();
    } catch { desktopExists = false; }
  }
  const workflowsDir = opts.workflowsDir?.trim() ?? '';
  const workflows: LocalWorkflowEntry[] = (await walkReadOnlyFilesAsync(workflowsDir, '.json')).map(
    ({ relPath, name, sizeBytes, mtimeMs }) => ({ relPath, name, sizeBytes, mtimeMs }),
  );
  const loras: LocalLoraEntry[] = [];
  const seen = new Set<string>();
  const outputReal = await safeRealDirAsync(opts.outputDir);
  if (outputReal) {
    for (const f of await walkReadOnlyFilesAsync(outputReal, '.safetensors')) {
      seen.add(f.relPath.toLowerCase());
      loras.push({
        relPath: f.relPath, name: f.name, sizeBytes: f.sizeBytes,
        sizeMb: Math.round((f.sizeBytes / (1024 * 1024)) * 10) / 10, source: 'output', mtimeMs: f.mtimeMs,
      });
    }
  }
  const localLorasDir = opts.localLorasDir?.trim() ?? '';
  const localLorasReal = await safeRealDirAsync(localLorasDir);
  if (localLorasReal && localLorasReal.toLowerCase() !== outputReal?.toLowerCase()) {
    for (const f of await walkReadOnlyFilesAsync(localLorasReal, '.safetensors')) {
      const prefixed = `local/${f.relPath}`;
      if (seen.has(prefixed.toLowerCase())) continue;
      seen.add(prefixed.toLowerCase());
      loras.push({
        relPath: prefixed, name: f.name, sizeBytes: f.sizeBytes,
        sizeMb: Math.round((f.sizeBytes / (1024 * 1024)) * 10) / 10, source: 'comfy_local', mtimeMs: f.mtimeMs,
      });
    }
  }
  const installations = opts.installationsJsonPath?.trim()
    ? await readInstallationsJsonReadOnlyAsync(opts.installationsJsonPath)
    : null;
  return { desktopExe, desktopExists, workflowsDir, workflows, workflowCount: workflows.length, localLorasDir, loras, installations };
}

export async function resolveWorkflowFilesAsync(
  workflowsDir: string,
  selected: boolean | string[] | undefined,
): Promise<{ relPath: string; fullPath: string; sizeBytes: number }[]> {
  if (!selected || (Array.isArray(selected) && selected.length === 0)) return [];
  const all = await walkReadOnlyFilesAsync(workflowsDir, '.json');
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
