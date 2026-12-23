const MAX_INPUT_BYTES = 262_144;
const MAX_DEPTH = 20;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

interface YamlLine { lineNo: number; indent: number; text: string; }

const SINGLE_QUOTED_RE = /^'(?:[^']|'')*'$/;

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

export function decodeStrictUtf8(input: string | Uint8Array): string {
  if (typeof input !== 'string') {
    if (input.byteLength > MAX_INPUT_BYTES) throw new Error('模型画像文件超过 256 KB 大小上限');
    let decoded: string;
    try { decoded = UTF8_DECODER.decode(input); } catch { throw new Error('模型画像包含非法 UTF-8 字节序列'); }
    if (decoded.includes('\0')) throw new Error('模型画像禁止包含 NUL 空字节');
    return decoded;
  }
  if (Buffer.byteLength(input, 'utf8') > MAX_INPUT_BYTES) throw new Error('模型画像文本超过 256 KB 大小上限');
  if (input.includes('\0')) throw new Error('模型画像禁止包含 NUL 空字节');
  if (input.includes('\uFFFD') || hasLoneSurrogate(input)) throw new Error('模型画像包含非法 UTF-8 字符或孤立代理项');
  return input;
}

export function assertNoForbiddenKeys(value: unknown, depth = 0): void {
  if (depth > MAX_DEPTH) throw new Error('模型画像嵌套层级过深');
  if (Array.isArray(value)) { for (const item of value) assertNoForbiddenKeys(item, depth + 1); return; }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error(`禁止使用原型污染键名：${key}`);
      assertNoForbiddenKeys((value as Record<string, unknown>)[key], depth + 1);
    }
  }
}

function scanUnquoted(text: string, onChar: (ch: string, idx: number, depth: number) => boolean | void): { quoteOpen: boolean; depth: number } {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"') {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") { i++; continue; }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    if (onChar(ch, i, depth) === true) return { quoteOpen: false, depth };
  }
  return { quoteOpen: quote !== null, depth };
}

function stripTrailingComment(raw: string, lineNo: number): string {
  let cut = raw.length;
  const res = scanUnquoted(raw, (ch, idx) => {
    if (ch === '\t') throw new Error(`第 ${lineNo} 行禁止在 YAML 语法中使用 Tab 字符`);
    if (ch === '#' && (idx === 0 || raw[idx - 1] === ' ')) { cut = idx; return true; }
  });
  if (res.quoteOpen) throw new Error(`第 ${lineNo} 行 YAML 字符串引号未闭合`);
  return raw.slice(0, cut).trimEnd();
}

function assertNoForbiddenYamlSyntax(expr: string, lineNo: number): void {
  const s = expr.trim();
  if (!s || s.startsWith('"') || s.startsWith("'")) return;
  if (/^[&*!]/.test(s)) throw new Error(`第 ${lineNo} 行禁止使用 YAML 锚点、别名或标签语法`);
  if (/^<<\s*:/.test(s)) throw new Error(`第 ${lineNo} 行禁止使用 YAML 合并键（<<）`);
}

function findUnquotedColon(text: string): number {
  let found = -1;
  scanUnquoted(text, (ch, idx, depth) => {
    if (depth === 0 && ch === ':' && (idx + 1 === text.length || text[idx + 1] === ' ')) { found = idx; return true; }
  });
  return found;
}

function splitTopLevelCommas(inner: string, lineNo: number): string[] {
  const parts: string[] = [];
  let start = 0;
  const res = scanUnquoted(inner, (ch, idx, depth) => {
    if (depth < 0) throw new Error(`第 ${lineNo} 行内联括号不匹配`);
    if (depth === 0 && ch === ',') { parts.push(inner.slice(start, idx).trim()); start = idx + 1; }
  });
  if (res.quoteOpen || res.depth !== 0) throw new Error(`第 ${lineNo} 行内联集合未正确闭合`);
  const tail = inner.slice(start).trim();
  if (tail.length > 0 || parts.length > 0) parts.push(tail);
  return parts;
}

function parseKey(rawKey: string, lineNo: number): string {
  const t = rawKey.trim();
  if (!t) throw new Error(`第 ${lineNo} 行缺少键名`);
  if (t === '<<') throw new Error(`第 ${lineNo} 行禁止使用 YAML 合并键（<<）`);
  let key: string;
  if (t.startsWith('"')) {
    try { const p = JSON.parse(t); if (typeof p !== 'string') throw 0; key = p; }
    catch { throw new Error(`第 ${lineNo} 行双引号键名格式无效`); }
  } else if (t.startsWith("'")) {
    if (!SINGLE_QUOTED_RE.test(t)) throw new Error(`第 ${lineNo} 行单引号键名格式无效`);
    key = t.slice(1, -1).replace(/''/g, "'");
  } else { assertNoForbiddenYamlSyntax(t, lineNo); key = t; }
  if (FORBIDDEN_KEYS.has(key)) throw new Error(`第 ${lineNo} 行禁止使用原型污染键名：${key}`);
  return key;
}

function parseScalar(raw: string, lineNo: number, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Error(`第 ${lineNo} 行嵌套层级超过上限`);
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return null;
  assertNoForbiddenYamlSyntax(s, lineNo);
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new Error(`第 ${lineNo} 行双引号字符串未闭合`);
    try { return JSON.parse(s); } catch { throw new Error(`第 ${lineNo} 行双引号字符串转义无效`); }
  }
  if (s.startsWith("'")) {
    if (!SINGLE_QUOTED_RE.test(s)) throw new Error(`第 ${lineNo} 行单引号字符串格式无效或未闭合`);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) throw new Error(`第 ${lineNo} 行内联数组未闭合`);
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items = splitTopLevelCommas(inner, lineNo);
    if (items.some((x) => x === '')) throw new Error(`第 ${lineNo} 行内联数组包含空元素`);
    return items.map((item) => parseScalar(item, lineNo, depth + 1));
  }
  if (s.startsWith('{')) {
    if (!s.endsWith('}')) throw new Error(`第 ${lineNo} 行内联对象未闭合`);
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const out: Record<string, unknown> = {};
    for (const entry of splitTopLevelCommas(inner, lineNo)) {
      const colonIdx = findUnquotedColon(entry);
      if (colonIdx <= 0) throw new Error(`第 ${lineNo} 行内联对象缺少键值分隔符`);
      const k = parseKey(entry.slice(0, colonIdx), lineNo);
      if (Object.prototype.hasOwnProperty.call(out, k)) throw new Error(`第 ${lineNo} 行内联对象存在重复键：${k}`);
      out[k] = parseScalar(entry.slice(colonIdx + 1), lineNo, depth + 1);
    }
    return out;
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(s)) {
    const num = Number(s);
    if (Number.isFinite(num)) return num;
  }
  if (s === '|' || s === '>' || s === '|-' || s === '>-') {
    throw new Error(`第 ${lineNo} 行不支持多行块标量语法（${s}），请使用引号字符串`);
  }
  return s;
}

function tokenizeYamlLines(source: string): YamlLine[] {
  const rawLines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  const lines: YamlLine[] = [];
  let seenContent = false;
  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const raw = rawLines[i]!;
    const leading = (raw.match(/^[ \t]*/) ?? [''])[0]!;
    if (leading.includes('\t')) throw new Error(`第 ${lineNo} 行禁止使用 Tab 缩进，请改用空格`);
    const trimmed = stripTrailingComment(raw.slice(leading.length), lineNo);
    if (!trimmed) continue;
    if (trimmed === '---') { if (seenContent) throw new Error(`第 ${lineNo} 行不支持多文档 YAML（---）`); continue; }
    if (trimmed === '...') break;
    seenContent = true;
    lines.push({ lineNo, indent: leading.length, text: trimmed });
  }
  return lines;
}

export function parseStrictYaml(source: string): unknown {
  const lines = tokenizeYamlLines(source);
  if (lines.length === 0) throw new Error('YAML 内容为空');
  let pos = 0;

  const parseBlock = (expectedIndent: number, depth: number): unknown => {
    if (depth > MAX_DEPTH) throw new Error('YAML 嵌套层级超过上限');
    const first = lines[pos];
    if (!first || first.indent < expectedIndent) return null;
    if (first.indent !== expectedIndent) throw new Error(`第 ${first.lineNo} 行缩进异常（期望 ${expectedIndent} 空格，实际 ${first.indent} 空格）`);
    return first.text === '-' || first.text.startsWith('- ') ? parseSeq(expectedIndent, depth) : parseMap(expectedIndent, depth);
  };

  const parseSeq = (indent: number, depth: number): unknown[] => {
    const arr: unknown[] = [];
    while (pos < lines.length) {
      const cur = lines[pos]!;
      if (cur.indent < indent) break;
      if (cur.indent > indent) throw new Error(`第 ${cur.lineNo} 行序列项缩进异常`);
      if (cur.text !== '-' && !cur.text.startsWith('- ')) break;
      const rest = cur.text.slice(1).trim();
      pos++;
      if (!rest) { const next = lines[pos]; arr.push(next && next.indent > indent ? parseBlock(next.indent, depth + 1) : null); continue; }
      assertNoForbiddenYamlSyntax(rest, cur.lineNo);
      const colonIdx = findUnquotedColon(rest);
      if (colonIdx > 0) {
        const key = parseKey(rest.slice(0, colonIdx), cur.lineNo);
        const valText = rest.slice(colonIdx + 1).trim();
        const itemObj: Record<string, unknown> = {};
        const entryIndent = indent + (cur.text.length - cur.text.slice(1).trimStart().length);
        if (valText) itemObj[key] = parseScalar(valText, cur.lineNo, depth + 1);
        else { const next = lines[pos]; itemObj[key] = next && next.indent > entryIndent ? parseBlock(next.indent, depth + 1) : null; }
        if (pos < lines.length && lines[pos]!.indent === entryIndent && !lines[pos]!.text.startsWith('- ')) {
          for (const [k, v] of Object.entries(parseMap(entryIndent, depth + 1))) {
            if (Object.prototype.hasOwnProperty.call(itemObj, k)) throw new Error(`第 ${cur.lineNo} 行对象存在重复键：${k}`);
            itemObj[k] = v;
          }
        } else if (pos < lines.length && lines[pos]!.indent > indent) {
          throw new Error(`第 ${lines[pos]!.lineNo} 行序列对象缩进不一致`);
        }
        arr.push(itemObj);
      } else arr.push(parseScalar(rest, cur.lineNo, depth + 1));
    }
    return arr;
  };

  const parseMap = (indent: number, depth: number): Record<string, unknown> => {
    const obj: Record<string, unknown> = {};
    while (pos < lines.length) {
      const cur = lines[pos]!;
      if (cur.indent < indent) break;
      if (cur.indent > indent) throw new Error(`第 ${cur.lineNo} 行映射缩进异常`);
      if (cur.text === '-' || cur.text.startsWith('- ')) throw new Error(`第 ${cur.lineNo} 行映射中出现意外序列项`);
      assertNoForbiddenYamlSyntax(cur.text, cur.lineNo);
      const colonIdx = findUnquotedColon(cur.text);
      if (colonIdx <= 0) throw new Error(`第 ${cur.lineNo} 行缺少键值对分隔符 ':'`);
      const key = parseKey(cur.text.slice(0, colonIdx), cur.lineNo);
      if (Object.prototype.hasOwnProperty.call(obj, key)) throw new Error(`第 ${cur.lineNo} 行存在重复键：${key}`);
      const valText = cur.text.slice(colonIdx + 1).trim();
      pos++;
      if (valText) obj[key] = parseScalar(valText, cur.lineNo, depth + 1);
      else {
        const next = lines[pos];
        if (next && next.indent > indent) obj[key] = parseBlock(next.indent, depth + 1);
        else if (next && next.indent === indent && (next.text === '-' || next.text.startsWith('- '))) obj[key] = parseSeq(indent, depth + 1);
        else obj[key] = null;
      }
    }
    return obj;
  };

  const result = parseBlock(0, 0);
  if (pos < lines.length) throw new Error(`第 ${lines[pos]!.lineNo} 行存在未解析的多余缩进内容`);
  return result;
}

export function parseYamlOrJson(input: string | Uint8Array): unknown {
  const text = decodeStrictUtf8(input).trim();
  if (!text) throw new Error('模型画像内容不能为空');
  if (text.startsWith('{') || text.startsWith('[')) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (err) { throw new Error(`JSON 解析失败：${err instanceof Error ? err.message : String(err)}`); }
    assertNoForbiddenKeys(parsed);
    return parsed;
  }
  const parsed = parseStrictYaml(text);
  assertNoForbiddenKeys(parsed);
  return parsed;
}
