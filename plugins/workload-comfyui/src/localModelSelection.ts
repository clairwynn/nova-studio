import { open } from 'node:fs/promises';
import { z } from 'zod';
import { localModelDigest } from './localModelDigest.js';
import { indexModels } from './workflowInspection.js';

export async function selectedLocalModels(root: string, ids: string[], signal: AbortSignal) {
  if (!ids.length) return [];
  const models = await indexModels(root, false, signal);
  const selected = [];
  for (const id of new Set(ids)) {
    const model = models.get(id);
    if (!model) throw new Error('所选本机模型已移动或变化，请重新选择');
    selected.push({...model.item, sha256: await localModelDigest(model.path, signal)});
  }
  return selected;
}

const tensor = z.object({
  dtype: z.string().regex(/^[A-Z0-9_]{1,24}$/),
  shape: z.array(z.number().int().nonnegative().safe()),
  data_offsets: z.tuple([z.number().int().nonnegative().safe(), z.number().int().nonnegative().safe()]),
});

export async function readLocalModelPrecision(file: string, size: number, signal: AbortSignal) {
  if (!/\.safetensors$/i.test(file)) return [];
  const fd = await open(file, 'r');
  try {
    signal.throwIfAborted();
    const prefix = Buffer.alloc(8);
    if ((await fd.read(prefix, 0, prefix.length, 0)).bytesRead !== 8) throw new Error('模型文件头不完整');
    const length = prefix.readBigUInt64LE();
    if (length < 2n || length > 64n * 1024n ** 2n || length > BigInt(size - 8)) throw new Error('模型文件头长度异常');
    const raw = Buffer.alloc(Number(length));
    if ((await fd.read(raw, 0, raw.length, 8)).bytesRead !== raw.length) throw new Error('模型文件头不完整');
    signal.throwIfAborted();
    const table = z.record(z.unknown()).parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)));
    delete table.__metadata__;
    const rows = Object.values(table).map(value => tensor.parse(value))
      .sort((a, b) => a.data_offsets[0] - b.data_offsets[0] || a.data_offsets[1] - b.data_offsets[1]);
    const totals = new Map<string, number>();
    let end = 0;
    for (const {dtype, data_offsets: [a, b]} of rows) {
      if (a !== end || b < a) throw new Error('模型张量范围不完整');
      totals.set(dtype, (totals.get(dtype) ?? 0) + b - a);
      end = b;
    }
    if (!rows.length || end !== size - 8 - raw.length || (await fd.stat()).size !== size) throw new Error('模型文件已变化或不完整');
    return [...totals].sort((a, b) => b[1] - a[1]).map(([dtype, bytes]) => ({dtype, bytes}));
  } finally { await fd.close(); }
}
