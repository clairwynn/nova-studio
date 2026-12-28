import ts from 'typescript';

const BUTTONS = new Set(['Button', 'button']);
const SUBTITLE_CONTAINERS = new Set(['p', 'div', 'span']);
const INLINE_TEXT_TAGS = new Set(['span', 'strong', 'em', 'small', 'br', 'b']);
const CLASS_COMPOSERS = new Set(['cn', 'clsx', 'classNames']);
const COLOR_FIELDS = /^(?:background(?:Color|Image)?|(?:border|outline)(?:Color|Top|Bottom|Left|Right)?|color|fill|stroke|boxShadow|textShadow)$/;
const HEX = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})(?![\da-f])/i;
const EXPLAINED_LABEL = /[（(][^）)]*(?:选填|必填|默认|留空|为空|示例|例如|禁用|不用|不含|含义|启用)[^）)]*[）)]/u;
const TECHNICAL_BOILERPLATE = /零拷贝联接|双层防烧卡看门狗|原生 OpenSSH 隧道|立即登录首个账号|开始抢卡并启动|停卡结束计费/u;
const API_PATH = /(?:^|https?:\/\/[^/]+)\/api(?:\/|$)/u;

const space = (value) => value.replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/gu, ' ').trim();
const unique = (items) => Array.from(new Set(items));
const longest = (items, limit) => items.find((item) => Array.from(item).length > limit);
const joinText = (left, right) => unique(left.flatMap((prefix) => right.map((suffix) => prefix + suffix)));
const EMPTY = [''];

function nameOf(node) {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return '';
}

const jsxTag = (node) => node.tagName?.getText() ?? '';

function sourceBindings(source) {
  const bindings = new Map();
  const remember = (name, expression) => {
    if (name) bindings.set(name, bindings.has(name) ? undefined : expression);
  };
  function walk(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
        && (node.parent.flags & ts.NodeFlags.Const)) {
      remember(node.name.text, node.initializer);
    }
    if (ts.isFunctionDeclaration(node) && node.body) remember(node.name?.text, node);
    ts.forEachChild(node, walk);
  }
  walk(source);
  return bindings;
}

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))) node = node.expression;
  return node;
}

function staticText(node, bindings, seen = new Set()) {
  if (!node) return EMPTY;
  node = unwrap(node);
  if (seen.has(node)) return EMPTY;
  const follow = (part) => staticText(part, bindings, new Set([...seen, node]));

  if (ts.isJsxText(node) || ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isNumericLiteral(node)) return [node.text];
  if (ts.isJsxExpression(node)) return follow(node.expression);
  if (ts.isIdentifier(node)) return follow(bindings.get(node.text));
  if (ts.isConditionalExpression(node)) return unique([...follow(node.whenTrue), ...follow(node.whenFalse)]);
  if (ts.isArrayLiteralExpression(node)) return node.elements.reduce(
    (values, child) => joinText(joinText(values, [' ']), follow(child)), EMPTY,
  );
  if (ts.isCallExpression(node) && CLASS_COMPOSERS.has(nameOf(node.expression))) {
    return node.arguments.reduce((values, child) => joinText(joinText(values, [' ']), follow(child)), EMPTY);
  }
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.PlusToken) return joinText(follow(node.left), follow(node.right));
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return unique(['', ...follow(node.right)]);
    if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) {
      return unique([...follow(node.left), ...follow(node.right)]);
    }
    return EMPTY;
  }
  if (ts.isTemplateExpression(node)) {
    return node.templateSpans.reduce(
      (values, span) => joinText(joinText(values, follow(span.expression)), [span.literal.text]),
      [node.head.text],
    );
  }
  if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
    if (ts.isJsxElement(node) && /^(svg|InfoTooltip|i|kbd)$/.test(jsxTag(node.openingElement))) return EMPTY;
    return node.children.reduce((values, child) => joinText(values, follow(child)), EMPTY);
  }
  return EMPTY;
}

function attributes(node, name) {
  return node.attributes.properties.filter((entry) => ts.isJsxAttribute(entry) && entry.name.getText() === name);
}

function isSubtitleLine(raw) {
  const node = unwrap(raw);
  if (!node) return false;
  if (ts.isJsxExpression(node)) return isSubtitleLine(node.expression);
  if (ts.isConditionalExpression(node)) return isSubtitleLine(node.whenTrue) || isSubtitleLine(node.whenFalse);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return isSubtitleLine(node.right);
  }
  if (!ts.isJsxElement(node)) return false;
  const tag = jsxTag(node.openingElement);
  return SUBTITLE_CONTAINERS.has(tag) && (tag !== 'div' || node.children.every((child) =>
    !ts.isJsxElement(child) || INLINE_TEXT_TAGS.has(jsxTag(child.openingElement))));
}

function siblingSubtitle(heading) {
  const nodes = [];
  let anchor = heading;
  for (let depth = 0; depth < 2; depth += 1) {
    const parent = anchor.parent;
    if (!parent || (!ts.isJsxElement(parent) && !ts.isJsxFragment(parent))) break;
    const index = parent.children.indexOf(anchor);
    const siblings = parent.children.slice(index + 1).filter((child) => !ts.isJsxText(child) || child.text.trim());
    const candidate = siblings[0];
    if (isSubtitleLine(candidate)) nodes.push(candidate);
    if (siblings.length) break;
    anchor = parent;
  }
  return nodes;
}

function intervalCall(raw, bindings, seen = new Set()) {
  const node = unwrap(raw);
  if (!node || seen.has(node)) return false;
  if (nameOf(node) === 'setInterval') return true;
  return ts.isIdentifier(node) && intervalCall(bindings.get(node.text), bindings, new Set([...seen, node]));
}

function apiPolling(callback, bindings) {
  const visited = new Set();
  function search(raw) {
    const node = unwrap(raw);
    if (!node || visited.has(node)) return false;
    visited.add(node);
    if (ts.isIdentifier(node)) return search(bindings.get(node.text));
    if (ts.isCallExpression(node)) {
      const method = nameOf(node.expression);
      const endpoint = staticText(node.arguments[0], bindings);
      if (endpoint.some((value) => API_PATH.test(value))) return true;
      if ((method === 'apiFetch' || method === 'fetchJSON') && endpoint.some((value) => value.startsWith('/'))) return true;
      if (search(bindings.get(method))) return true;
    }
    return Boolean(ts.forEachChild(node, (child) => search(child) || undefined));
  }
  return search(callback);
}

function scanCss(contents, addAt) {
  const css = contents.replace(/\/\*[\s\S]*?\*\//g, (value) => value.replace(/[^\r\n]/g, ' '));
  for (const match of css.matchAll(/(?:^|[{;])\s*([-A-Za-z]+)\s*:\s*([^;{}\r\n]+)/gm)) {
    const [, property, value] = match;
    if (!property.startsWith('--stelaxis-') && HEX.test(value)) addAt('hardcoded-hex-color', match.index, property);
  }
}

export function scanUiSource(file, text) {
  const findings = [];
  const seen = new Set();
  const lines = text.split('\n');
  const counts = { headings: 0, buttons: 0 };
  function record(rule, line, column, detail) {
    const key = [rule, line, column, detail].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ file, line, column, rule, detail });
  }
  const locations = [];
  let offset = 0;
  for (const line of lines) {
    locations.push(offset);
    offset += line.length + 1;
  }

  if (file.endsWith('.css')) {
    scanCss(text, (rule, position, detail) => {
      const index = locations.findLastIndex((line) => line <= position);
      record(rule, index + 1, position - locations[index] + 1, detail);
    });
    return { findings, counts };
  }

  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const bindings = sourceBindings(source);
  const add = (rule, node, detail) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    record(rule, line + 1, character + 1, detail);
  };
  const texts = (node) => unique(staticText(node, bindings).map(space).filter(Boolean));
  const subtitle = (node, content = node) => {
    const value = texts(content).find((entry) => entry.split('·').map((item) => item.trim()).filter(Boolean).length >= 3
      || TECHNICAL_BOILERPLATE.test(entry));
    if (value) add('redundant-subtitle', node, value);
  };
  const anyKeyword = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword || node.kind === ts.SyntaxKind.JSDocAllType) add('typescript-any', node, 'explicit any');
  };

  function visit(node) {
    anyKeyword(node);
    for (const tag of ts.getJSDocTags(node)) {
      function docWalk(part) {
        anyKeyword(part);
        ts.forEachChild(part, docWalk);
      }
      docWalk(tag);
    }
    if (ts.isCallExpression(node) && intervalCall(node.expression, bindings) && apiPolling(node.arguments[0], bindings)) {
      add('set-interval-api-poll', node, 'timer invokes an API route');
    }
    if (ts.isPropertyAssignment(node) && COLOR_FIELDS.test(nameOf(node.name)) && texts(node.initializer).some((entry) => HEX.test(entry))) {
      add('hardcoded-hex-color', node, nameOf(node.name));
    }

    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tag = jsxTag(opening);
      if (tag === 'h1') {
        counts.headings += 1;
        const value = longest(texts(node), 12);
        if (value) add('h1-length', opening, value);
        for (const next of siblingSubtitle(node)) subtitle(next);
      }
      if (BUTTONS.has(tag)) {
        counts.buttons += 1;
        const value = longest(texts(node), 10);
        if (value) add('button-label-length', opening, value);
        else {
          const phrase = texts(node).find((entry) => TECHNICAL_BOILERPLATE.test(entry));
          if (phrase) add('redundant-button-label', opening, phrase);
        }
      }
      if (tag === 'label') {
        const note = texts(node).find((entry) => EXPLAINED_LABEL.test(entry));
        if (note) add('form-label-note', opening, note);
      }
      for (const attribute of opening.attributes.properties) {
        if (!ts.isJsxAttribute(attribute)) continue;
        const name = attribute.name.getText();
        const values = texts(attribute.initializer);
        if ((name === 'className' || COLOR_FIELDS.test(name)) && values.some((value) => HEX.test(value))) {
          add('hardcoded-hex-color', attribute, name);
        }
        if (name === 'label' && /^(Input|Textarea|Select|Switch|PathPickerInput)$/u.test(tag)) {
          const note = values.find((value) => EXPLAINED_LABEL.test(value));
          if (note) add('form-label-note', attribute, note);
        }
      }
      if (/PageHeader|PageTitle/u.test(tag)) {
        for (const attribute of attributes(opening, 'subtitle')) subtitle(attribute, attribute.initializer);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { findings, counts };
}
