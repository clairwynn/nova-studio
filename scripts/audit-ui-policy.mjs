import ts from 'typescript';
import { jsxTag, nameOf, staticText, unwrap } from './audit-ast-helpers.mjs';

const banned = /零拷贝联接|赋能|闭环|生态|矩阵|全景|战役|底座|抓手|革命性|极致|一站式|无感|无缝|全链路|智能化|智能|魔法|炼丹|星枢|建议|推荐|试试|你可以|请先尝试|最好|优先选择|小贴士|注意不要|\b(?:recommended|suggested)\b/iu;
const chinese = /[\p{Script=Han}]/u;
const copyField = /^(?:aria-label|aria-description|alt|badge|body|caption|children|confirmLabel|description|detail|emptyText|emptyTitle|error|fact|helperText|hint|label|message|notice|placeholder|reason|subtitle|summary|text|title|tooltip|warning)$/i;
const copyCall = /^(?:alert|notify|setError|setMessage|setNotice|setCheckError)$/;
const retired = /\/diagnostic-fix(?=$|[/?#"'\s])/u;
const backdrop = /(?:stelaxis-overlay|::backdrop|(?:modal|dialog|drawer)[-_]?(?:backdrop|overlay|scrim)|(?:backdrop|overlay|scrim)[-_]?(?:modal|dialog|drawer))/i;
const blur = /\bblur\(\s*(?!0(?:\.0+)?(?:[a-z%]+)?\s*\))[^)]+\)/i;
const blurClass = /(?:^|[\s:])backdrop-blur(?:-(?!(?:none|0|\[0(?:px)?\])(?=\s|$))[^\s]+)?(?=\s|$)/;
const viewport = /(?:^|\s)fixed(?=$|\s)/;
const zeroInset = /^0(?:px)?(?:\s+0(?:px)?){0,3}(?:\s*!important)?$/i;
const inset = /(?:^|\s)inset-0(?=$|\s)/;
const fullWidth = /(?:^|\s)w-(?:screen|dvw|svw|lvw|full)(?=$|\s)/;
const fullHeight = /(?:^|\s)h-(?:screen|dvh|svh|lvh|full)(?=$|\s)/;

function checkCopy(values, node, add) {
  for (const value of values) {
    const term = banned.exec(value.replace(/(?:B\/A|TF32)[ \t]*矩阵/giu, ''))?.[0];
    if (term) { add('banned-ui-copy', node, term); return; }
  }
}

function fieldTexts(opening, name, bindings) {
  const attribute = opening.attributes.properties.find(entry => ts.isJsxAttribute(entry) && nameOf(entry.name) === name);
  return staticText(attribute?.initializer, bindings);
}

function scanBackdrop(node, bindings, add) {
  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  const classes = fieldTexts(opening, 'className', bindings);
  const inline = opening.attributes.properties.find(entry =>
    ts.isJsxAttribute(entry) && nameOf(entry.name) === 'style');
  const style = unwrap(inline?.initializer && ts.isJsxExpression(inline.initializer)
    ? inline.initializer.expression : undefined);
  const props = style && ts.isObjectLiteralExpression(style) ? style.properties : [];
  const prop = name => props.flatMap(item => ts.isPropertyAssignment(item) && nameOf(item.name) === name
    ? staticText(item.initializer, bindings) : []);
  const cssFixed = prop('position').includes('fixed');
  const cssFull = prop('inset').some(value => zeroInset.test(value.trim()));
  const semantic = backdrop.test(jsxTag(opening)) || classes.some(value => backdrop.test(value));
  const full = cssFixed && cssFull || classes.some(value => viewport.test(value) && (
    inset.test(value) || fullWidth.test(value) && fullHeight.test(value) || ['top', 'bottom', 'left', 'right'].every(side =>
      new RegExp('(?:^|\\s)' + side + '-0(?=$|\\s)').test(value))
  ));
  if ((semantic || full) && (classes.some(value => blurClass.test(value)) ||
      [...prop('backdropFilter'), ...prop('WebkitBackdropFilter')].some(value => blur.test(value)))) {
    add('modal-backdrop-blur', opening, 'blur on modal or full-viewport backdrop');
  }
}

export function scanBackdropCss(css, add) {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, text => text.replace(/[^\n\r]/g, ' '));
  for (const match of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [, selector, declarations] = match;
    const fixed = /\bposition\s*:\s*fixed\b/i.test(declarations);
    const insetValue = /(?:^|;)\s*inset\s*:\s*([^;]+)/i.exec(declarations)?.[1];
    const whole = zeroInset.test(insetValue?.trim() ?? '') ||
      ['top', 'bottom', 'left', 'right'].every(side =>
        new RegExp('\\b' + side + '\\s*:\\s*0(?:px)?\\s*(?:;|$)', 'i').test(declarations));
    const filters = Array.from(declarations.matchAll(/(?:^|;)\s*(?:-webkit-)?backdrop-filter\s*:\s*([^;]+)/gi));
    if ((backdrop.test(selector) || fixed && whole) && filters.some(filter => blur.test(filter[1]))) {
      add('modal-backdrop-blur', match.index + selector.search(/\S/u), 'blur on modal or full-viewport backdrop');
    }
  }
}

function portalImports(source) {
  const functions = new Set(), namespaces = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const target = statement.moduleSpecifier.text;
    const imported = target === 'react-dom' ? 'createPortal' : target === '@stelaxis/ui' ? 'renderOverlayPortal' : '';
    if (!imported || statement.importClause?.isTypeOnly) continue;
    const clause = statement.importClause;
    if (target === 'react-dom' && clause?.name) namespaces.set(clause.name.text, imported);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, imported);
    else if (bindings) for (const binding of bindings.elements) {
      if (!binding.isTypeOnly && (binding.propertyName ?? binding.name).text === imported) functions.add(binding.name.text);
    }
  }
  return { functions, namespaces };
}

function returnValues(node) {
  if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) return [node.body];
  const results = [];
  function visit(part) {
    if (ts.isReturnStatement(part) && part.expression) results.push(part.expression);
    else if (!ts.isFunctionLike(part)) ts.forEachChild(part, visit);
  }
  if (node.body) visit(node.body);
  return results;
}

function isPortalCall(node, imports, bindings) {
  if (!ts.isCallExpression(node)) return false;
  const callee = unwrap(node.expression);
  if (ts.isIdentifier(callee)) return imports.functions.has(callee.text) && !bindings.has(callee.text);
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const receiver = nameOf(callee.expression);
  return imports.namespaces.get(receiver) === callee.name.text && !bindings.has(receiver);
}

function scanShellToasts(source, imports, bindings, add) {
  function visit(node, outsideShell) {
    if (isPortalCall(node, imports, bindings)) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tag = jsxTag(opening);
      if (tag === 'AppShell') return;
      if (tag === 'ToastProvider') outsideShell = true;
      if (outsideShell && (/^(?:Toast|Notification)(?:Shelf|Stack|Rail|Viewport|Region|List|Host)$/u.test(tag) ||
          fieldTexts(opening, 'className', bindings).some(value => /\b(?:toast|notification)-(?:footer|shelf|stack|rail|viewport|region)\b/u.test(value)))) {
        add('toast-outside-portal', opening, 'notification output in the application layout');
        return;
      }
    }
    ts.forEachChild(node, child => visit(child, outsideShell));
  }
  if (!source.text.includes('AppShell') || !source.text.includes('ToastProvider')) return;
  visit(source, false);
}

export function scanToastProvider(source, bindings, add) {
  const imports = portalImports(source);
  scanShellToasts(source, imports, bindings, add);
  const provider = bindings.get('ToastProvider');
  if (!provider) return;
  const seen = new Set();
  function verify(raw) {
    const node = unwrap(raw);
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      const visible = node.children.filter(child => !ts.isJsxText(child) || child.text.trim());
      if (visible.length) visible.forEach(verify);
      else if (ts.isJsxElement(node)) add('toast-outside-portal', node, 'notification output in provider layout');
    } else if (ts.isJsxExpression(node)) verify(node.expression);
    else if (ts.isConditionalExpression(node)) { verify(node.whenTrue); verify(node.whenFalse); }
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) verify(node.right);
    else if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) { verify(node.left); verify(node.right); }
    else if (nameOf(node) === 'children' || node.kind === ts.SyntaxKind.NullKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.TrueKeyword) return;
    else if (ts.isIdentifier(node) && bindings.get(node.text)) verify(bindings.get(node.text));
    else if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (isPortalCall(node, imports, bindings)) return;
      const local = bindings.get(nameOf(callee));
      if (local && ts.isFunctionLike(local)) returnValues(local).forEach(verify);
      else add('toast-outside-portal', node, 'notification render without a portal');
    } else if (ts.isJsxSelfClosingElement(node) && jsxTag(node) === 'AppShell') return;
    else add('toast-outside-portal', node, 'notification output in provider layout');
  }
  const def = unwrap(provider);
  if (ts.isFunctionLike(def)) returnValues(def).forEach(verify);
  else if (ts.isCallExpression(def) && ['memo', 'forwardRef'].includes(nameOf(def.expression))) {
    const component = unwrap(def.arguments[0]);
    if (component && ts.isFunctionLike(component)) returnValues(component).forEach(verify);
  }
}

export function scanUiPolicyNode(node, bindings, add) {
  if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
    const parent = node.parent;
    // Import paths and non-computed dictionary keys are machine-facing.
    const metadata = (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) ||
      (parent.name === node && (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)));
    if (!metadata) {
      const values = staticText(node, bindings);
      if (values.some(value => retired.test(value) || value === 'diagnostic-fix')) add('retired-route', node, '/diagnostic-fix');
      const isClass = ts.isJsxAttribute(parent) && nameOf(parent.name) === 'className';
      const phrases = isClass ? [] : values.filter(value => chinese.test(value) || /[ \t]/u.test(value.trim()));
      if (phrases.length) checkCopy(phrases, node, add);
    }
  }
  if (ts.isJsxText(node)) checkCopy([node.text], node, add);
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
    const opening = ts.isJsxElement(node) ? node.openingElement : node;
    if (ts.isJsxElement(node) && /^(?:Badge|Tooltip|label|button|Button|span)$/u.test(jsxTag(opening))) {
      checkCopy(staticText(node, bindings), opening, add);
    }
    for (const property of opening.attributes.properties) {
      if (ts.isJsxAttribute(property) && copyField.test(nameOf(property.name))) {
        checkCopy(staticText(property.initializer, bindings), property, add);
      }
    }
    scanBackdrop(node, bindings, add);
  }
  if (ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent)) {
    checkCopy(staticText(node.expression, bindings), node, add);
  }
  if (ts.isPropertyAssignment(node) && copyField.test(nameOf(node.name))) {
    checkCopy(staticText(node.initializer, bindings), node, add);
  }
  if (ts.isShorthandPropertyAssignment(node) && copyField.test(nameOf(node.name))) {
    checkCopy(staticText(node.name, bindings), node, add);
  }
  if (ts.isNewExpression(node) && /Error$/.test(nameOf(node.expression)) || ts.isThrowStatement(node)) {
    const argument = ts.isThrowStatement(node) ? node.expression : node.arguments?.[0];
    checkCopy(staticText(argument, bindings), node, add);
  }
  if (ts.isCallExpression(node)) {
    const callee = nameOf(node.expression);
    const args = callee === 'toast' ? node.arguments.slice(1) : copyCall.test(callee) ? node.arguments.slice(0, 1) : [];
    for (const arg of args) checkCopy(staticText(arg, bindings), node, add);
  }
}
