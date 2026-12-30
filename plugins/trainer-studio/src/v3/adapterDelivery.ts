import fs from 'node:fs';
import path from 'node:path';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import type { VerifiedStagedFile } from '../deliveryChunked.js';
import { assertManifestNoSecrets } from '../manifestRedaction.js';
import { record } from './compute.js';

const folder = /^[\p{L}\p{N}_.-]+_step[1-9]\d*_[a-f0-9]{14}$/u;
const components = new Set(['transformer', 'text_encoder', 'text_encoder_2']);
export const adapterMetadata = (file: string) => {
  const parts = file.split('/');
  return parts[0] === 'exports' && folder.test(parts[1] ?? '') && (
    parts.length === 3 && parts[2] === 'adapter_manifest.json' ||
    parts.length === 4 && components.has(parts[2]!) && parts[3] === 'adapter_config.json');
};

export function adapterRoot(run: RunRecord) {
  if (run.engineId !== 'stelaxis.training-engine' || run.config.mode !== 'engine') return undefined;
  const effective = record(record(run.config.extraConfig).stelaxisV3);
  if (effective.outputFormat !== 'diffusers') return undefined;
  const name = path.posix.basename(run.metrics.telemetry?.checkpointPath ?? '', '.safetensors');
  return folder.test(name) ? 'exports/' + name + '/' : '';
}

async function metadata(file: VerifiedStagedFile | undefined, secrets: readonly (string | undefined)[]) {
  if (!file || !adapterMetadata(file.relPath) || file.bytes > 4 * 1024 ** 2) throw new Error('导出配置缺失或过大');
  const value = await fs.promises.readFile(file.stagingPath, 'utf8');
  assertManifestNoSecrets(value, secrets);
  return record(JSON.parse(value));
}

const validKeys = new Set(['peft_type','bias','inference_mode','r','lora_alpha','lora_dropout','target_modules',
  'rank_pattern','alpha_pattern','use_rslora','use_dora']);
function checkConfig(item: Awaited<ReturnType<typeof metadata>>) {
  if (item.peft_type !== 'LORA' || item.bias !== 'none' || item.inference_mode !== true ||
      item.use_rslora !== false || item.use_dora !== false || item.lora_dropout !== 0 ||
      !Number.isSafeInteger(item.r) || Number(item.r) <= 0 || item.r !== item.lora_alpha ||
      Object.keys(item).some(k => !validKeys.has(k)) || !Array.isArray(item.target_modules) || !item.target_modules.length ||
      !item.target_modules.every(k => typeof k === 'string' && /^[\w.-]{1,512}$/.test(k)) ||
      JSON.stringify(item.rank_pattern) !== JSON.stringify(item.alpha_pattern) ||
      !Object.entries(record(item.rank_pattern)).every(([key, rank]) => (item.target_modules as string[]).includes(key) &&
        Number.isSafeInteger(rank) && Number(rank) > 0)) throw new Error('PEFT 配置与导出格式不一致');
}

export async function verifyAdapterSet(run: RunRecord, files: VerifiedStagedFile[], secrets: readonly (string | undefined)[]) {
  const root = adapterRoot(run);
  if (root === undefined) return;
  if (!root) throw new Error('缺少终步导出目录');
  const items = new Map(files.filter(f => f.relPath.startsWith(root)).map(f => [f.relPath.slice(root.length), f]));
  const manifest = items.get('adapter_manifest.json');
  const meta = await metadata(manifest, secrets);
  if (!manifest || manifest.sha256 !== run.metrics.telemetry?.adapterManifestSha256 ||
      meta.step !== run.metrics.step || !Array.isArray(meta.components) || !meta.components.length ||
      Object.keys(meta).length !== 3 || new Set(meta.components).size !== meta.components.length ||
      !meta.components.every(c => components.has(c))) throw new Error('导出清单与终步回执不一致');
  const expected = ['pytorch_lora_weights.safetensors'];
  for (const role of meta.components) {
    expected.push(role + '/adapter_config.json', role + '/adapter_model.safetensors');
    checkConfig(await metadata(items.get(role + '/adapter_config.json'), secrets));
  }
  const rows = record(meta.files);
  if (items.size !== expected.length + 1 || Object.keys(rows).length !== expected.length) throw new Error('导出文件集合不完整');
  for (const key of expected) {
    const source = items.get(key), row = record(rows[key]);
    if (!source || row.sha256 !== source.sha256 || row.size !== source.bytes || Object.keys(row).length !== 2) {
      throw new Error('导出文件与清单的内容摘要不一致');
    }
  }
}
