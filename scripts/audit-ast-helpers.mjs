import ts from 'typescript';

const CLASS_COMPOSERS = new Set(['cn', 'clsx', 'classNames']);
const unique = (items) => Array.from(new Set(items));
const joinText = (left, right) => unique(left.flatMap((prefix) => right.map((suffix) => prefix + suffix)));
const EMPTY = [''];

export function nameOf(node) {
  if (!node) return '';
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return '';
}

export const jsxTag = (node) => node.tagName?.getText() ?? '';

export function sourceBindings(source) {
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

export function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))) node = node.expression;
  return node;
}

export function staticText(node, bindings, seen = new Set()) {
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
