import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  histL1,
  rgbMad,
} from './imageFingerprint.js';
import type { ImageFormat } from './imageHeader.js';
import { albumReader, type AlbumMedia } from './albumIndex.js';
import { runImageTask } from './imageWorker.js';
import { mediaFile,token } from './albumPaths.js';

const NEAR_READ_MAX_BYTES = 16 * 1024 * 1024;
const MAX_BUCKET_PAIRWISE = 400;
const PNG_RGB_MAD_THRESHOLD = 5.0;
const FALLBACK_SIZE_RATIO_THRESHOLD = 0.02;
const FALLBACK_HIST_L1_THRESHOLD = 0.08;
const FALLBACK_MIN_BYTES = 512;

export interface DuplicateGroupDetail {
  id: string;
  kind: 'exact' | 'near';
  reason: string;
  files: string[];
  keepSuggestion: string;
  removableFiles: string[];
  wastedBytes: number;
}

export interface DatasetDedupeReport {
  totalImages: number;
  duplicateGroups: string[][];
  exactGroups: string[][];
  nearGroups: string[][];
  groups: DuplicateGroupDetail[];
  duplicateFileCount: number;
  reclaimableBytes: number;
}

interface DedupeOptions {
  includeNear?: boolean;
  entries?: AlbumMedia[];
}

interface RepFeatures {
  file: { fullPath: string; size: number };
  format: ImageFormat;
  pngRgbFp: Uint8Array | null;
  jpegScanHash: string | null;
  byteHist: Float64Array | null;
  loaded: boolean;
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function componentFeatures(dir: string, entry: AlbumMedia): Promise<RepFeatures[]> {
  const keys = entry.peer ? [entry.filename, entry.peer] : [entry.filename];
  return Promise.all(entry.components.map(async (header, i) => {
    const fullPath = mediaFile(dir, keys[i]!);
    return { file: { fullPath, size: (await fs.promises.stat(fullPath)).size }, format: header.format,
      pngRgbFp: null, jpegScanHash: null, byteHist: null, loaded: false };
  }));
}

async function loadRepFeatures(rep:RepFeatures){
  if(rep.loaded)return;
  rep.loaded=true;
  if(rep.file.size<=0||rep.file.size>NEAR_READ_MAX_BYTES)return;
  try{
    const result=await runImageTask({kind:'features',file:rep.file.fullPath,format:rep.format});
    if('features'in result){
      rep.pngRgbFp=result.features.rgb??null;
      rep.jpegScanHash=result.features.scan??null;
      rep.byteHist=result.features.hist??null;
    }
  }catch{/* Unreadable image, skip perceptual comparison. */}
}

function areNearDuplicates(a:RepFeatures,b:RepFeatures){
  if(a.pngRgbFp&&b.pngRgbFp)return rgbMad(a.pngRgbFp,b.pngRgbFp)<=PNG_RGB_MAD_THRESHOLD;
  if(a.jpegScanHash&&b.jpegScanHash)return a.jpegScanHash===b.jpegScanHash;
  if(a.byteHist&&b.byteHist&&a.file.size>=FALLBACK_MIN_BYTES&&b.file.size>=FALLBACK_MIN_BYTES){
    const ratio=Math.abs(a.file.size-b.file.size)/Math.max(a.file.size,b.file.size);
    return ratio<=FALLBACK_SIZE_RATIO_THRESHOLD&&histL1(a.byteHist,b.byteHist)<=FALLBACK_HIST_L1_THRESHOLD;
  }
  return false;
}

function perceptualBands(rep:RepFeatures){
  if(rep.jpegScanHash)return ['jpeg:'+rep.jpegScanHash];
  if(rep.pngRgbFp){
    const rgb=rep.pngRgbFp;
    const side=Math.round(Math.sqrt(rgb.length/3));
    const value=(i:number)=>rgb[i]!*.299+rgb[i+1]!*.587+rgb[i+2]!*.114;
    const bands:number[]=[];
    for(let y=0;y<8;y++){
      let bits=0;
      for(let x=0;x<8;x++){
        const row=Math.floor(y*(side-1)/7)*side;
        const left=Math.floor(x*(side-1)/8),right=Math.ceil((x+1)*(side-1)/8);
        bits=(bits<<1)|Number(value((row+left)*3)>value((row+right)*3));
      }
      bands.push(bits);
    }
    return bands.map((bits,i)=>'png:'+i+':'+bits);
  }
  if(rep.byteHist){
    const size=Math.floor(Math.log(rep.file.size)/Math.log(1.02));
    return [size-1,size,size+1].map(bin=>'byte:'+bin);
  }
  return [];
}

const digests=new Map<string,{revision:string;digest:string}>();
async function mediaDigest(file:string){
  const revision=token(file), prior=digests.get(file);
  if(prior?.revision===revision)return prior.digest;
  const digest=await computeFileSha256(file);
  if(token(file)!==revision)throw new Error('素材在比较时变化');
  digests.delete(file);
  digests.set(file,{revision,digest});
  if(digests.size>8192)digests.delete(digests.keys().next().value!);
  return digest;
}

function ufFind(parent: number[], x: number): number {
  let cur = x;
  while ((parent[cur] ?? cur) !== cur) {
    const p = parent[cur] ?? cur;
    parent[cur] = parent[p] ?? p;
    cur = p;
  }
  return cur;
}

function ufUnion(parent: number[], a: number, b: number): void {
  const ra = ufFind(parent, a);
  const rb = ufFind(parent, b);
  if (ra !== rb) parent[rb] = ra;
}

export async function analyzeDatasetDuplicates(dirPath: string, opts: DedupeOptions = {}): Promise<DatasetDedupeReport> {
  const scanned = opts.entries ?? (await albumReader.snapshot(dirPath)).items;
  const byFile = new Map(scanned.map(item => [item.filename, item]));
  const shaClusters = new Map<string, AlbumMedia[]>();
  for (const item of scanned) {
    if (item.size <= 0 || item.unpaired) continue;
    const keys = item.peer ? [item.filename, item.peer] : [item.filename];
    try {
      const parts: string[] = [];
      for (const key of keys) parts.push(await mediaDigest(mediaFile(dirPath,key)));
      const identity = [item.kind, ...parts].join(':');
      const list = shaClusters.get(identity) ?? [];
      list.push(item);
      shaClusters.set(identity, list);
    } catch {
      // The file was unreadable or removed while comparing; it cannot be proposed for removal.
    }
  }

  const shaKeys = Array.from(shaClusters.keys()).sort();
  const exactGroups: string[][] = [];
  for (const sha of shaKeys) {
    const members = shaClusters.get(sha) ?? [];
    if (members.length >= 2) {
      exactGroups.push(members.map((m) => m.filename).sort((a, b) => a.localeCompare(b)));
    }
  }
  exactGroups.sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));

  const parent = Array.from({ length: shaKeys.length }, (_, i) => i);
  if (opts.includeNear !== false) {
    const buckets = new Map<string, { idx: number; reps: RepFeatures[] }[]>();
    for (let idx = 0; idx < shaKeys.length; idx++) {
      const first = shaClusters.get(shaKeys[idx]!)?.[0];
      if (!first || first.corrupted || first.kind === 'video') continue;
      try {
        const key = [first.kind, ...first.components.map(h => `${h.format}:${h.width}x${h.height}`)].join('/');
        const group = buckets.get(key) ?? [];
        group.push({ idx, reps: await componentFeatures(dirPath, first) });
        buckets.set(key, group);
      } catch {
        // A disappearing component cannot be compared.
      }
    }
    for(const bucket of buckets.values()){
      if(bucket.length<2)continue;
      const bands=new Map<string,typeof bucket>();
      for(let i=0;i<bucket.length;i++){
        const right=bucket[i]!;
        for(const rep of right.reps)await loadRepFeatures(rep);
        let candidates:typeof bucket;
        if(bucket.length<=MAX_BUCKET_PAIRWISE)candidates=bucket.slice(0,i);
        else{
          const keys=perceptualBands(right.reps[0]!);
          candidates=[...new Set(keys.flatMap(key=>bands.get(key)??[]))];
          for(const key of keys){
            const prior=bands.get(key)??[];
            prior.push(right);
            bands.set(key,prior);
          }
        }
        for(const left of candidates){
          if(ufFind(parent,left.idx)===ufFind(parent,right.idx))continue;
          if(left.reps.every((rep,at)=>areNearDuplicates(rep,right.reps[at]!)))ufUnion(parent,left.idx,right.idx);
        }
      }
    }
  }

  const components = new Map<number, { shaCount: number; files: string[] }>();
  for (let idx = 0; idx < shaKeys.length; idx++) {
    const root = ufFind(parent, idx);
    const members = shaClusters.get(shaKeys[idx] ?? '') ?? [];
    const comp = components.get(root) ?? { shaCount: 0, files: [] };
    comp.shaCount += 1;
    for (const m of members) comp.files.push(m.filename);
    components.set(root, comp);
  }

  const nearGroups: string[][] = [];
  const rawGroups: { kind: 'exact' | 'near'; files: string[] }[] = [];
  for (const comp of components.values()) {
    if (comp.files.length < 2) continue;
    comp.files.sort((a, b) => a.localeCompare(b));
    const kind = comp.shaCount > 1 ? 'near' : 'exact';
    if (kind === 'near') nearGroups.push(comp.files);
    rawGroups.push({ kind, files: comp.files });
  }
  nearGroups.sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
  rawGroups.sort((a, b) => (a.files[0] ?? '').localeCompare(b.files[0] ?? ''));

  let duplicateFileCount = 0;
  let reclaimableBytes = 0;
  const groups: DuplicateGroupDetail[] = rawGroups.map((g, i) => {
    const sortedForKeep = [...g.files].sort((a, b) => {
      const ia = byFile.get(a);
      const ib = byFile.get(b);
      const capDiff = Number((ib?.captionStatus === 'ok')) - Number((ia?.captionStatus === 'ok'));
      if (capDiff !== 0) return capDiff;
      const sizeDiff = (ib?.size ?? 0) - (ia?.size ?? 0);
      return sizeDiff !== 0 ? sizeDiff : a.localeCompare(b);
    });
    const keepSuggestion = sortedForKeep[0] ?? g.files[0] ?? '';
    const removableFiles = g.files.filter((f) => f !== keepSuggestion);
    const wastedBytes = removableFiles.reduce((sum, f) => sum + (byFile.get(f)?.size ?? 0), 0);
    duplicateFileCount += removableFiles.length;
    reclaimableBytes += wastedBytes;
    return {
      id: `${g.kind}-${i + 1}`,
      kind: g.kind,
      reason: g.kind === 'exact' ? 'SHA-256 完全一致' : '对应素材的尺寸与像素内容近似',
      files: g.files,
      keepSuggestion,
      removableFiles,
      wastedBytes,
    };
  });

  return {
    totalImages: scanned.length,
    duplicateGroups: groups.map((g) => g.files),
    exactGroups,
    nearGroups,
    groups,
    duplicateFileCount,
    reclaimableBytes,
  };
}
