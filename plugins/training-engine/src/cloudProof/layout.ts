import { posix } from 'node:path';
import type { CatalogFile, CatalogTree } from './ports.js';
import { basename, CatalogReader, deployable, isIndex, isWeight } from './catalog.js';
import type { Origin } from './origins.js';
import { rejected } from './schema.js';
import type { ComponentRole } from './schema.js';

const folders: Record<ComponentRole, string[]> = {
  transformer:['transformer','unet','backbone'],
  text_conditioner:['text_conditioner','llm_adapter'],
  text_encoder:['text_encoder'], vae:['vae'], tokenizer:['tokenizer'], t5_tokenizer:['t5_tokenizer'], scheduler:['scheduler'],
};
export const repositoryDescriptors = ['model_index.json','modular_model_index.json'];

export async function selectFiles(reader: CatalogReader, origin: Origin, tree: CatalogTree, role: ComponentRole) {
  const explicit = origin.filename;
  const matching = explicit ? reader.files(tree, (name) => name === explicit)
    .filter((file) => !origin.fileId || file.fileId === origin.fileId) : [];
  if (explicit && matching.length !== 1)
    rejected('MODEL_CLOUD_FILE', '所选版本找不到唯一的模型文件',409);
  if (matching[0] && !deployable(basename(matching[0])))
    rejected('MODEL_CLOUD_FILE', '所选文件不是可用的 SafeTensors 或组件配置');

  const eligible = (path: string) =>
    deployable(posix.basename(path)) && !repositoryDescriptors.includes(posix.basename(path));
  const dirs = explicit ? [posix.dirname(explicit)] : folders[role];
  const groups = dirs.map((dir) => reader.files(tree, (path) =>
    posix.dirname(path) === dir && eligible(path) &&
      (tree.source !== 'civitai' || path === explicit)));
  const present = groups.filter((group) => group.length);
  if (present.length > 1) rejected('MODEL_CLOUD_AMBIGUOUS', '仓库使用了重复的组件目录');
  let files = present[0] ?? [];
  if (!explicit && !files.length && role === 'transformer') {
    files = reader.files(tree, (path) => posix.dirname(path) === '.' &&
      eligible(path));
  }
  if (tree.source === 'civitai') files = matching;

  const selected = matching[0];
  const selectedName = selected && basename(selected);
  const mapped: Array<{index:CatalogFile; members:Set<string>}> = [];
  for (const index of files.filter((file) => isIndex(basename(file)))) {
    if (selectedName && isIndex(selectedName) && selectedName !== basename(index)) continue;
    const members = await reader.members(origin,tree,index);
    if (selectedName && isWeight(selectedName) && !members.has(selectedName)) continue;
    mapped.push({index,members});
  }
  if (mapped.length > 1) rejected('MODEL_CLOUD_SHARDS', '目录中有多个可选分片索引，请选择一个准确索引');
  const group = mapped[0];
  if (group) {
    const shards = files.filter((file) => group.members.has(basename(file)));
    if (shards.length !== group.members.size || new Set(shards.map(basename)).size !== group.members.size)
      rejected('MODEL_CLOUD_SHARDS', '分片索引包含缺失或重复的权重文件');
    files = [group.index,...shards,...files.filter((file) => !isIndex(basename(file)) && !isWeight(basename(file)))];
  } else if (selectedName && isWeight(selectedName)) {
    if (/-\d{2,}-of-\d{2,}\.safetensors$/i.test(selectedName)) {
      rejected('MODEL_CLOUD_SHARDS', '选择的权重是单分片，需要对应索引与全部权重');
    }
    files = files.filter((file) => (!isWeight(basename(file)) && !isIndex(basename(file))) ||
      (file.path === explicit && (origin.fileId === undefined || file.fileId === origin.fileId)));
  } else if (files.filter((file) => isWeight(basename(file))).length > 1) {
    rejected('MODEL_CLOUD_AMBIGUOUS', '目录含多份未索引的完整权重，请选择准确文件');
  }
  if (files.length > 1024 || new Set(files.map((file) => basename(file).normalize('NFKC').toLowerCase())).size !== files.length)
    rejected('MODEL_CLOUD_COLLISION', '组件文件超出上限或路径重复');
  return files;
}

// Both loaders use fixed names when given an unindexed exported directory.
export function stageBasename(role: ComponentRole, file: CatalogFile, selectedSingle: boolean) {
  const name = basename(file);
  if (!selectedSingle || !isWeight(name)) return name;
  if (role === 'text_encoder') return 'model.safetensors';
  if (role === 'vae' || role === 'text_conditioner' || role === 'transformer') return 'diffusion_pytorch_model.safetensors';
  return name;
}

export function componentConfigs(reader: CatalogReader, origin: Origin, tree: CatalogTree, role: ComponentRole) {
  const dirs = origin.filename ? [posix.dirname(origin.filename)] : folders[role];
  return reader.files(tree, (name) => dirs.includes(posix.dirname(name)) && posix.basename(name) === 'config.json');
}

const weights = new Set<ComponentRole>(['transformer','vae','text_encoder','text_conditioner']);
export function complete(role: ComponentRole, files: CatalogFile[], requiresConfig: boolean) {
  if (weights.has(role) && !files.some((file) => isWeight(basename(file)))) return false;
  if (requiresConfig && !files.some((file) => basename(file) === 'config.json')) return false;
  if (role === 'tokenizer' || role === 't5_tokenizer') {
    const names = new Set(files.map(basename));
    if (!names.has('tokenizer_config.json')) return false;
    return names.has('tokenizer.json') || (role === 't5_tokenizer'
      ? names.has('spiece.model') : names.has('vocab.json') && names.has('merges.txt'));
  }
  if (role === 'scheduler') return files.some((file) => basename(file) === 'scheduler_config.json');
  return !!files.length;
}
