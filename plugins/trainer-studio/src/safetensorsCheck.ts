import fs from 'node:fs';

export const MAX_SAFETENSORS_HEADER_BYTES = 100 * 1024 * 1024;

export const SAFETENSORS_DTYPE_BYTES: Readonly<Record<string, number>> = Object.freeze({
  BOOL: 1, U8: 1, I8: 1, F8_E5M2: 1, F8_E4M3: 1,
  I16: 2, U16: 2, F16: 2, BF16: 2,
  I32: 4, U32: 4, F32: 4,
  F64: 8, I64: 8, U64: 8, C64: 8,
});

const DTYPE_BYTES_MAP: ReadonlyMap<string, bigint> = new Map(
  Object.entries(SAFETENSORS_DTYPE_BYTES).map(([k, v]) => [k, BigInt(v)]),
);
const MAX_HEADER_BIGINT = BigInt(MAX_SAFETENSORS_HEADER_BYTES);
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

export type SafetensorsErrorCode =
  | 'io_error'
  | 'empty'
  | 'short_header'
  | 'header_too_large'
  | 'invalid_json'
  | 'no_tensors'
  | 'invalid_tensor'
  | 'invalid_offsets'
  | 'truncated'
  | 'trailing_mismatch';

export type SafetensorsCheckResult =
  | { ok: true; tensorCount: number; headerBytes: number; dataBytes: number; fileBytes: number }
  | { ok: false; code: SafetensorsErrorCode; reason: string };

interface TensorSpan { name: string; begin: bigint; end: bigint; }

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const fail = (code: SafetensorsErrorCode, reason: string): SafetensorsCheckResult => ({ ok: false, code, reason });

async function readExact(fh: fs.promises.FileHandle, buf: Buffer, filePos: number): Promise<boolean> {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesRead } = await fh.read(buf, offset, buf.length - offset, filePos + offset);
    if (bytesRead <= 0) return false;
    offset += bytesRead;
  }
  return true;
}

function validateMetadataEntry(raw: unknown): SafetensorsCheckResult | null {
  if (!isPlainObject(raw)) return fail('invalid_json', 'safetensors __metadata__ 必须为对象');
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') return fail('invalid_json', `safetensors __metadata__.${k} 必须为字符串`);
  }
  return null;
}

function validateTensorEntry(
  name: string,
  raw: unknown,
): { ok: true; span: TensorSpan } | { ok: false; res: SafetensorsCheckResult } {
  if (!isPlainObject(raw)) return { ok: false, res: fail('invalid_tensor', `张量 ${name} 条目必须为对象`) };
  const dtypeBytes = typeof raw.dtype === 'string' ? DTYPE_BYTES_MAP.get(raw.dtype) : undefined;
  if (dtypeBytes === undefined) {
    return { ok: false, res: fail('invalid_tensor', `张量 ${name} 包含非法 dtype：${String(raw.dtype)}`) };
  }
  if (!Array.isArray(raw.shape)) {
    return { ok: false, res: fail('invalid_tensor', `张量 ${name} 缺少合法 shape 数组`) };
  }
  let hasZeroDim = false;
  for (const dim of raw.shape) {
    if (typeof dim !== 'number' || !Number.isSafeInteger(dim) || dim < 0) {
      return { ok: false, res: fail('invalid_tensor', `张量 ${name} 的 shape 含非法维度`) };
    }
    if (dim === 0) hasZeroDim = true;
  }
  if (!Array.isArray(raw.data_offsets) || raw.data_offsets.length !== 2) {
    return { ok: false, res: fail('invalid_offsets', `张量 ${name} 的 data_offsets 必须为二元数组`) };
  }
  const beginRaw: unknown = raw.data_offsets[0];
  const endRaw: unknown = raw.data_offsets[1];
  if (
    typeof beginRaw !== 'number' || typeof endRaw !== 'number'
    || !Number.isSafeInteger(beginRaw) || !Number.isSafeInteger(endRaw)
    || beginRaw < 0 || endRaw < 0 || beginRaw > endRaw
  ) {
    return { ok: false, res: fail('invalid_offsets', `张量 ${name} 的 data_offsets 越界或起止倒置`) };
  }
  const [begin, end] = [BigInt(beginRaw), BigInt(endRaw)];
  const spanBytes = end - begin;
  let elemCount = hasZeroDim ? 0n : 1n;
  if (!hasZeroDim) {
    for (const dim of raw.shape as number[]) {
      elemCount *= BigInt(dim);
      if (elemCount > spanBytes) {
        return { ok: false, res: fail('invalid_offsets', `张量 ${name} 的 data_offsets 长度与 dtype×shape 不匹配`) };
      }
    }
  }
  const expectedBytes = elemCount * dtypeBytes;
  if (spanBytes !== expectedBytes) {
    return {
      ok: false,
      res: fail('invalid_offsets', `张量 ${name} 的 data_offsets 长度（${spanBytes}）与 dtype×shape（${expectedBytes}）不匹配`),
    };
  }
  return { ok: true, span: { name, begin, end } };
}

export async function validateSafetensorsFile(fullPath: string): Promise<SafetensorsCheckResult> {
  if (!fullPath || fullPath.includes('\0')) return fail('io_error', 'safetensors 文件路径非法');
  let fh: fs.promises.FileHandle | undefined;
  try {
    const lst = await fs.promises.lstat(fullPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return fail('io_error', '拒绝符号链接或非普通文件作为 safetensors 模型');
    fh = await fs.promises.open(fullPath, 'r');
    const st = await fh.stat({ bigint: true });
    if (!st.isFile()) return fail('io_error', '目标不是普通文件');
    const fileSize = st.size;
    if (fileSize === 0n) return fail('empty', 'safetensors 文件为空（0 字节）');
    if (fileSize < 10n) return fail('short_header', `safetensors 文件过短（${fileSize} 字节），不足最小头长度`);

    const lenBuf = Buffer.allocUnsafe(8);
    if (!await readExact(fh, lenBuf, 0)) return fail('short_header', '无法读取 safetensors 8 字节头长度前缀');
    const headerLen = lenBuf.readBigUInt64LE(0);
    if (headerLen < 2n) return fail('short_header', `safetensors 头部长度过短（${headerLen} 字节）`);
    if (headerLen > MAX_HEADER_BIGINT) {
      return fail('header_too_large', `safetensors 头部声明过大（${headerLen} 字节），超过安全上限 ${MAX_SAFETENSORS_HEADER_BYTES} 字节`);
    }
    if (8n + headerLen > fileSize) {
      return fail('short_header', `safetensors 头部被截断（声明头长 ${headerLen} 字节，文件仅 ${fileSize} 字节）`);
    }
    const headerBytes = Number(headerLen);
    const headerBuf = Buffer.allocUnsafe(headerBytes);
    if (!await readExact(fh, headerBuf, 8)) return fail('short_header', 'safetensors 头部字节读取不完整');

    let parsed: unknown;
    try { parsed = JSON.parse(UTF8_FATAL_DECODER.decode(headerBuf)) as unknown; }
    catch { return fail('invalid_json', 'safetensors 头部不是合法的 UTF-8 JSON'); }
    if (!isPlainObject(parsed)) return fail('invalid_json', 'safetensors 头部 JSON 顶层必须为对象');

    const spans: TensorSpan[] = [];
    for (const [name, rawEntry] of Object.entries(parsed)) {
      if (name === '__metadata__') {
        const metaErr = validateMetadataEntry(rawEntry);
        if (metaErr) return metaErr;
        continue;
      }
      const tensorRes = validateTensorEntry(name, rawEntry);
      if (!tensorRes.ok) return tensorRes.res;
      spans.push(tensorRes.span);
    }
    if (spans.length === 0) return fail('no_tensors', 'safetensors 头部不包含任何模型张量');

    spans.sort((a, b) => (a.begin < b.begin ? -1 : a.begin > b.begin ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
    let prevEnd = 0n;
    for (const sp of spans) {
      if (sp.begin < prevEnd) return fail('invalid_offsets', `张量 ${sp.name} 的数据区间与前序张量重叠`);
      prevEnd = sp.end;
    }
    const expectedSize = 8n + headerLen + prevEnd;
    if (expectedSize > fileSize) {
      return fail('truncated', `safetensors 数据区被截断（期望总长 ${expectedSize} 字节，实际仅 ${fileSize} 字节）`);
    }
    if (expectedSize !== fileSize) {
      return fail('trailing_mismatch', `safetensors 文件总长与头部声明不闭合（期望 ${expectedSize} 字节，实际 ${fileSize} 字节）`);
    }
    return { ok: true, tensorCount: spans.length, headerBytes, dataBytes: Number(prevEnd), fileBytes: Number(fileSize) };
  } catch (err) {
    return fail('io_error', `读取 safetensors 失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (fh) { try { await fh.close(); } catch { /* ignore */ } }
  }
}

const BASH_PY_VALIDATOR = [
  'import os,json,sys',
  '_,p,m=sys.argv;J,I,T=json.loads,int,type;D=J(m);s=os.lstat(p);L=s.st_size;assert s.st_mode&61440==32768 and L>=10',
  'f=open(p,"rb");b=f.read(8);n=I.from_bytes(b,"little");assert len(b)==8 and 2<=n<=(100<<20)and 8+n<=L;r=f.read(n)',
  'assert len(r)==n;h=J(r.decode(),parse_constant=I);assert T(h)is dict;M=1<<53;K=min(L+1,M);q=[]',
  'for k,v in h.items():',
  ' assert T(v)is dict',
  ' if k=="__metadata__":assert all(T(x)is str for x in v.values());continue',
  ' t,g,o=v["dtype"],v["shape"],v["data_offsets"];assert t in D and T(g)is list is T(o)and len(o)==2;e=1',
  ' for d in g:assert T(d)is I and 0<=d<M;e=d and min(e*d,L+1)',
  ' a,z=o;assert T(a)is I is T(z)and 0<=a<=z<K and z-a==e*D[t];q.append((a,z))',
  'assert q;q.sort();u=0',
  'for a,z in q:assert a>=u;u=z',
  'assert 8+n+u==L',
].join('\\n');

const BASH_NODE_VALIDATOR =
  'f=require("fs");[,p,t]=process.argv;X=b=>{b||_};I=Number.isSafeInteger;A=Array.isArray;O=v=>v&&typeof v=="object"&&!A(v);P=v=>typeof v=="string";B=BigInt;J=JSON.parse;U=Buffer.alloc;R=f.readSync;D=J(t);X(f.lstatSync(p).isFile());d=f.openSync(p);s=f.fstatSync(d,{bigint:!0}).size;X(s>=10n);b=U(8);X(R(d,b,0,8,0)==8);n=b.readBigUInt64LE(0);X(n>=2n&&n<=(100<<20)&&8n+n<=s);N=Number(n);h=U(N);for(o=0;o<N;o+=r)X((r=R(d,h,o,N-o,8+o))>0);j=J(new TextDecoder("utf8",{fatal:!0}).decode(h));X(O(j));q=[];for(k in j){v=j[k];X(O(v));if(k=="__metadata__"){for(x in v)X(P(v[x]));continue}w=P(v.dtype)&&D[v.dtype]|0;g=v.shape;o=v.data_offsets;X(w&&A(g)&&A(o)&&o.length==2);[a,z]=o;X(I(a)&&I(z)&&a>=0&&z>=a&&z<=s);e=1n;for(x of g){X(I(x)&&x>=0);e=x?e*B(x):0n;if(e>s)e=s+1n}X(B(z-a)==e*B(w));q.push([a,z])}X(q.length);q.sort((x,y)=>x[0]-y[0]||x[1]-y[1]);u=0;for([a,z]of q){X(a>=u);u=z}X(8n+n+B(u)==s)';

export function buildBashSafetensorsCheckSnippet(): string {
  const dtypeJson = JSON.stringify(SAFETENSORS_DTYPE_BYTES);
  return [
    `_STD='${dtypeJson}'`,
    '_STP=;for _p in python3 python;do if $_p -I -c 0 &>/dev/null;then _STP=$_p;break;fi;done',
    'stelaxis_check_safetensors(){',
    `if [ -n "$_STP" ];then $_STP -I -c 'exec("""${BASH_PY_VALIDATOR}""")' "$1" "$_STD" &>/dev/null`,
    `elif command -v node &>/dev/null;then node -e '${BASH_NODE_VALIDATOR}' -- "$1" "$_STD" &>/dev/null`,
    'else return 1;fi;}',
  ].join('\n');
}
