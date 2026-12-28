import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeProvider, ExecResult } from '@stelaxis/plugin-sdk';

const inventoryPrefix = 'STELAXIS_DELIVERY_INVENTORY:';
const digest = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

export function provideMockDeliveryInventory(provider: ComputeProvider, simulatedRunLog: string): void {
  const originalExec = provider.exec?.bind(provider);
  const originalDownload = provider.downloadFile?.bind(provider);
  const remoteFiles = new Map<string, Map<string, Buffer>>();
  const sessionKey = (session: Parameters<ComputeProvider['exec']>[0]): string => session.id ?? session.name;

  provider.exec = async (session, script, opts): Promise<ExecResult> => {
    if (script.includes(inventoryPrefix + 'BEGIN')) {
      const outputDir = script.match(/\bS='([^']+)'/)?.[1];
      const runDir = script.match(/\bR='([^']*)'/)?.[1] || outputDir;
      if (!outputDir || !runDir || !provider.downloadAndExtractDir) {
        return { ok: false, exitCode: 1, stdout: '', stderr: 'Mock delivery inventory unavailable' };
      }
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-delivery-fixture-'));
      try {
        await provider.downloadAndExtractDir(session, outputDir, temp, { signal: opts?.signal });
        const lines = [inventoryPrefix + 'BEGIN'];
        const files = new Map<string, Buffer>();
        const logFile = path.join(temp, 'train.log');
        const log = fs.existsSync(logFile) ? fs.readFileSync(logFile) : Buffer.from(simulatedRunLog, 'utf8');
        files.set(runDir + '/train.log', log);
        lines.push(inventoryPrefix + 'LOG:' + log.length + ':' + digest(log) + ':' + runDir + '/train.log');
        for (const entry of fs.readdirSync(temp, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const fullPath = path.join(entry.parentPath, entry.name);
          const rel = path.relative(temp, fullPath).split(path.sep).join('/');
          const ext = path.extname(rel).toLowerCase();
          const kind = ['.safetensors', '.ckpt', '.pt'].includes(ext) ? 'weight'
            : ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? 'sample' : undefined;
          if (!kind) continue;
          const bytes = fs.readFileSync(fullPath);
          files.set(outputDir + '/' + rel, bytes);
          lines.push(inventoryPrefix + 'FILE:' + kind + ':' + bytes.length + ':' + digest(bytes) + ':' + rel);
        }
        remoteFiles.set(sessionKey(session), files);
        lines.push(inventoryPrefix + 'END');
        return { ok: true, exitCode: 0, stdout: lines.join('\n'), stderr: '' };
      } catch (error) {
        return { ok: false, exitCode: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }
    const result = await originalExec?.(session, script, opts) ?? { ok: true, exitCode: 0, stdout: '', stderr: '' };
    if (!script.includes('STELAXIS_DRIVE_') || result.stdout.includes('STELAXIS_DRIVE_VERIFIED:')) return result;
    const legacyWeights = result.stdout.match(/^STELAXIS_DRIVE_WEIGHTS:(.+)$/m)?.[1];
    const files = remoteFiles.get(sessionKey(session));
    if (!files || !legacyWeights) return result;
    const receipts = legacyWeights.split(',').flatMap((file) => {
      const rel = file.trim();
      const bytes = [...files].find(([remotePath]) => remotePath.endsWith('/' + rel))?.[1];
      return bytes ? ['STELAXIS_DRIVE_VERIFIED:' + digest(bytes) + ':' + bytes.length + ':' + rel] : [];
    });
    return { ...result, stdout: result.stdout + '\n' + receipts.join('\n') };
  };

  provider.downloadFile = async (session, remotePath, localPath, opts) => {
    const bytes = remoteFiles.get(sessionKey(session))?.get(remotePath);
    if (bytes === undefined) {
      if (!originalDownload) throw new Error('Mock remote file missing: ' + remotePath);
      return originalDownload(session, remotePath, localPath, opts);
    }
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, bytes);
  };
}
