import ts from 'typescript';
import { unwrap } from './audit-ast-helpers.mjs';

const subprocessMethods = new Set(['run', 'Popen', 'call', 'check_call', 'check_output']);
const directMethods = new Map(Object.entries({
  os: new Set(['system', 'execl', 'execle', 'execlp', 'execlpe', 'execv', 'execve', 'execvp', 'execvpe']),
  asyncio: new Set(['create_subprocess_exec', 'create_subprocess_shell']),
  subprocess: subprocessMethods,
}));
const lexical = /#[^\r\n]*|(?:[rubf]{0,2})(?:'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*")|[a-z_]\w*|[()[\]{}.,=:;]/gi;

function tokens(text) {
  return Array.from(text.matchAll(lexical), match => ({
    value: match[0], index: match.index, line: 0,
  })).filter(token => !token.value.startsWith('#'));
}

function stringValue(token) {
  return /^[rubf]{0,2}(["'])(.*)\1$/is.exec(token?.value ?? '')?.[2];
}

export function scanPythonShell(text, add) {
  const all = tokens(text);
  const names = new Map(Array.from(directMethods.keys(), name => [name, name]));
  const imported = new Set();
  const assigned = new Map();
  let line = 1, cursor = 0;
  for (const token of all) {
    for (; cursor < token.index; cursor++) if (text[cursor] === '\n') line++;
    token.line = line;
  }
  const val = index => all[index]?.value;
  const seen = new Set();

  function executable(index, visited = new Set()) {
    while (val(index) === '[' || val(index) === '(') index++;
    const token = all[index];
    if (!token || visited.has(index)) return undefined;
    if (/^bash(?:\s|$)/.test(stringValue(token) ?? '')) return token;
    if (val(index + 1) === '.' || val(index + 1) === '(') return undefined;
    const binding = assigned.get(token.value);
    return binding === undefined ? undefined : executable(binding, new Set([...visited, index]));
  }

  function record(index) {
    const raw = executable(index);
    if (!raw || seen.has(raw.index)) return;
    seen.add(raw.index);
    add('python-bare-bash', raw.index, 'use shutil.which("bash") or "bash" for the executable');
  }

  function checkArguments(open) {
    const first = val(open + 2) === '=' ? open + 3 : open + 1;
    record(first);
    let depth = 0;
    for (let j = open + 1; j < all.length; j++) {
      const current = val(j);
      if (depth === 0 && current === ')') break;
      if (depth === 0 && current === 'executable' && val(j + 1) === '=') record(j + 2);
      if (['(', '[', '{'].includes(current)) depth++;
      if ([')', ']', '}'].includes(current)) depth--;
    }
  }

  const continued = (prev, next) =>
    /\\[\t ]*\r?\n/.test(text.slice(all[prev].index + all[prev].value.length, all[next].index));

  for (let i = 0; i < all.length; i++) {
    if (val(i) === 'import' && (i === 0 || all[i - 1].line < all[i].line || val(i - 1) === ';')) {
      for (let j = i + 1; j < all.length && all[j].line === all[i].line && val(j) !== ';'; j++) {
        if (directMethods.get(val(j)) && val(j + 1) === 'as' && val(j + 2)) {
          names.set(val(j + 2), val(j));
          j += 2;
        }
      }
    }
    if (val(i) === 'from' && directMethods.get(val(i + 1)) && val(i + 2) === 'import') {
      const group = directMethods.get(val(i + 1));
      if (val(i + 3) === '(') {
        for (let j = i + 4; j < all.length && val(j) !== ')'; j++) {
          if (!group.has(val(j))) continue;
          if (val(j + 1) === 'as' && val(j + 2)) { imported.add(val(j + 2)); j += 2; }
          else imported.add(val(j));
        }
      } else {
        for (let j = i + 3; j < all.length && val(j) !== ';'; j++) {
          const prev = j === i + 3 ? i + 2 : j - 1;
          if (all[j].line !== all[prev].line && !continued(prev, j)) break;
          if (!group.has(val(j))) continue;
          if (val(j + 1) === 'as' && val(j + 2)) { imported.add(val(j + 2)); j += 2; }
          else imported.add(val(j));
        }
      }
    }
    const current = val(i);
    if (/^[a-z_]\w*$/i.test(current) && val(i + 1) === '=' && val(i + 2) !== '=' &&
        (i === 0 || all[i - 1].line < all[i].line || val(i - 1) === ';')) {
      assigned.set(current, i + 2);
    }
    if (val(i + 1) === '.' && val(i + 3) === '(' && directMethods.get(names.get(current))?.has(val(i + 2))) {
      checkArguments(i + 3);
    } else if (imported.has(current) && val(i + 1) === '(') checkArguments(i + 1);
  }
}

function literalSegment(source, node) {
  const raw = node.getText(source).slice(1, -1);
  const text = ts.isNoSubstitutionTemplateLiteral(node) && ts.isTaggedTemplateExpression(node.parent)
    ? (node.rawText ?? raw)
    : node.text;
  return { text, raw, start: node.getStart(source) + 1 };
}

function collectArrayItems(source, rawNode, bindings, seen) {
  const node = unwrap(rawNode);
  if (!node || seen.has(node)) return null;
  const next = new Set([...seen, node]);
  if (ts.isIdentifier(node)) {
    const bound = bindings?.get(node.text);
    return bound ? collectArrayItems(source, bound, bindings, next) : null;
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'concat') {
    const base = collectArrayItems(source, node.expression.expression, bindings, next);
    if (!base) return null;
    const out = [...base];
    for (const arg of node.arguments) {
      const more = collectArrayItems(source, arg, bindings, next);
      if (more) out.push(...more);
      else out.push(collectSegments(source, arg, bindings, next) ?? [{ text: ' __expr__ ', raw: '', start: arg.getStart(source) }]);
    }
    return out;
  }
  if (!ts.isArrayLiteralExpression(node)) return null;
  const items = [];
  for (const element of node.elements) {
    if (ts.isSpreadElement(element)) {
      const spread = collectArrayItems(source, element.expression, bindings, next);
      if (spread) items.push(...spread);
      else items.push([{ text: ' __expr__ ', raw: '', start: element.getStart(source) }]);
    } else {
      items.push(collectSegments(source, element, bindings, next) ?? [{ text: ' __expr__ ', raw: '', start: element.getStart(source) }]);
    }
  }
  return items;
}

function joinSegments(items, separator, joinStart) {
  const segments = [];
  for (let index = 0; index < items.length; index++) {
    if (index > 0 && separator) segments.push({ text: separator, raw: '', start: joinStart });
    segments.push(...items[index]);
  }
  return segments;
}

function collectSegments(source, rawNode, bindings, seen = new Set()) {
  const node = unwrap(rawNode);
  if (!node || seen.has(node)) return null;
  const next = new Set([...seen, node]);
  if (ts.isStringLiteralLike(node)) return [literalSegment(source, node)];
  if (ts.isTemplateExpression(node)) {
    const tagged = ts.isTaggedTemplateExpression(node.parent);
    const headRaw = node.head.getText(source).slice(1, -2);
    const segments = [{ text: tagged ? (node.head.rawText ?? headRaw) : node.head.text, raw: headRaw, start: node.head.getStart(source) + 1 }];
    for (const span of node.templateSpans) {
      const expr = collectSegments(source, span.expression, bindings, next);
      segments.push(...(expr ?? [{ text: ' __expr__ ', raw: '', start: span.expression.getStart(source) }]));
      const litRaw = span.literal.getText(source).slice(1, ts.isTemplateTail(span.literal) ? -1 : -2);
      segments.push({ text: tagged ? (span.literal.rawText ?? litRaw) : span.literal.text, raw: litRaw, start: span.literal.getStart(source) + 1 });
    }
    return segments;
  }
  if (ts.isIdentifier(node)) {
    const bound = bindings?.get(node.text);
    return bound ? collectSegments(source, bound, bindings, next) : null;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = collectSegments(source, node.left, bindings, next);
    const right = collectSegments(source, node.right, bindings, next);
    if (!left && !right) return null;
    return [
      ...(left ?? [{ text: ' __expr__ ', raw: '', start: node.left.getStart(source) }]),
      ...(right ?? [{ text: ' __expr__ ', raw: '', start: node.right.getStart(source) }]),
    ];
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'join') {
    const sep = node.arguments.length === 0 ? ','
      : collectSegments(source, node.arguments[0], bindings, next)?.map(part => part.text).join('');
    if (sep === undefined) return null;
    const items = collectArrayItems(source, node.expression.expression, bindings, next);
    return items ? joinSegments(items, sep, node.getStart(source)) : null;
  }
  return null;
}

function scanSegments(segments, add) {
  if (!segments?.length) return;
  let combined = '';
  const ranges = [];
  for (const segment of segments) {
    const from = combined.length;
    combined += segment.text;
    ranges.push({ ...segment, from, to: combined.length });
  }
  if (!/(?:subprocess|asyncio|os\.(?:exec|system))/.test(combined) || !/['"]bash\b/.test(combined)) return;
  scanPythonShell(combined, (rule, offset, detail) => {
    const hit = ranges.find(part => offset >= part.from && offset < part.to) ?? ranges[0];
    if (hit.raw === hit.text) { add(rule, hit.start + (offset - hit.from), detail); return; }
    const marker = hit.raw ? hit.raw.search(/['"]bash\b/) : -1;
    add(rule, hit.start + Math.max(marker, 0), detail);
  });
}

function outerParent(node) {
  let parent = node.parent;
  while (parent && ts.isParenthesizedExpression(parent)) parent = parent.parent;
  return parent;
}

export function scanEmbeddedPython(source, node, bindings, add) {
  if (typeof bindings === 'function') { add = bindings; bindings = undefined; }
  const parent = outerParent(node);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    if (parent && ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken) return;
    scanSegments(collectSegments(source, node, bindings), add);
    return;
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'join') {
    scanSegments(collectSegments(source, node, bindings), add);
    return;
  }
  if (ts.isArrayLiteralExpression(node)) {
    if (parent && ts.isPropertyAccessExpression(parent) && parent.name.text === 'join' &&
        ts.isCallExpression(parent.parent)) return;
    if (node.elements.length < 2) return;
    const items = collectArrayItems(source, node, bindings, new Set());
    if (items) scanSegments(joinSegments(items, '\n', node.getStart(source)), add);
    return;
  }
  if (!ts.isTemplateExpression(node) && !ts.isStringLiteralLike(node)) return;
  scanSegments(collectSegments(source, node, bindings), add);
}
