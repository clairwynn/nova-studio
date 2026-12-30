import ts from 'typescript';
import { nameOf, unwrap } from './audit-ast-helpers.mjs';

const walks = (node, visitor) => { visitor(node); ts.forEachChild(node, part => walks(part, visitor)); };
const stripAssertion = node => ts.isAsExpression(node) || ts.isTypeAssertionExpression(node);
const transparent = node => ts.isParenthesizedExpression(node) || stripAssertion(node) ||
  ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node);
const nullish = node => ts.isBinaryExpression(node) && [
  ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken,
].includes(node.operatorToken.kind);
const isNullOrUndefined = node => {
  const v = unwrap(node);
  return Boolean(v && (v.kind === ts.SyntaxKind.NullKeyword || ts.isIdentifier(v) && v.text === 'undefined'));
};
const isEmptyFallback = node => {
  const v = unwrap(node);
  return Boolean(v && (isNullOrUndefined(v) || ts.isObjectLiteralExpression(v) && !v.properties.length));
};

function absenceCheck(node, wholeBody) {
  const v = unwrap(node);
  if (!v || !ts.isBinaryExpression(v)) return undefined;
  const op = v.operatorToken.kind;
  const eq = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
  const neq = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
  if (!eq && !neq) return undefined;
  const hit = wholeBody(v.left) && isNullOrUndefined(v.right) || wholeBody(v.right) && isNullOrUndefined(v.left);
  return hit ? (eq ? 'absent' : 'present') : undefined;
}

function absenceBodyBranch(cond, wholeBody) {
  if (!ts.isConditionalExpression(cond)) return undefined;
  const kind = absenceCheck(cond.condition, wholeBody);
  if (kind === 'absent' && isEmptyFallback(cond.whenTrue)) return cond.whenFalse;
  return kind === 'present' && isEmptyFallback(cond.whenFalse) ? cond.whenTrue : undefined;
}

function alwaysExits(stmt) {
  if (!stmt) return false;
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (ts.isBlock(stmt)) return stmt.statements.some(alwaysExits);
  return ts.isIfStatement(stmt) && Boolean(stmt.elseStatement && alwaysExits(stmt.thenStatement) && alwaysExits(stmt.elseStatement));
}

function isBinaryTypeRef(program, module, raw) {
  const node = unwrap(raw);
  if (!node || !ts.isIdentifier(node)) return false;
  const ref = program.resolve(module, node);
  if (ref?.external) {
    const spec = ref.external.specifier.replace(/^node:/, '');
    return spec === 'stream' && ref.external.name === 'Readable' ||
      spec === 'stream/web' && ref.external.name === 'ReadableStream' ||
      spec === 'buffer' && ref.external.name === 'Buffer';
  }
  return !ref && ['Uint8Array', 'Buffer', 'ReadableStream'].includes(node.text);
}

function isBinaryGuard(program, module, raw, wholeBody) {
  const node = unwrap(raw);
  if (!node) return false;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return isBinaryGuard(program, module, node.left, wholeBody) || isBinaryGuard(program, module, node.right, wholeBody);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) {
    return wholeBody(node.left) && isBinaryTypeRef(program, module, node.right);
  }
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) ||
      node.arguments.length !== 1 || !wholeBody(node.arguments[0])) return false;
  const callee = node.expression;
  if (!ts.isIdentifier(callee.expression)) return false;
  const ref = program.resolve(module, callee.expression);
  const spec = ref?.external?.specifier.replace(/^node:/, '');
  return callee.name.text === 'isBuffer' && (spec === 'buffer' && ref.external.name === 'Buffer' || !ref && callee.expression.text === 'Buffer') ||
    callee.name.text === 'isView' && !ref && callee.expression.text === 'ArrayBuffer';
}

function isNegatedBinaryGuard(program, module, raw, wholeBody) {
  const node = unwrap(raw);
  if (!node) return false;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    return isNegatedBinaryGuard(program, module, node.left, wholeBody) || isNegatedBinaryGuard(program, module, node.right, wholeBody);
  }
  return ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken && isBinaryGuard(program, module, node.operand, wholeBody);
}

function isPluginRouteForward(program, module, item) {
  const prop = item.parent;
  const isBody = prop && (ts.isPropertyAssignment(prop) && prop.initializer === item && nameOf(prop.name) === 'body' ||
    ts.isShorthandPropertyAssignment(prop) && prop.name === item && nameOf(prop.name) === 'body');
  if (!isBody || !ts.isObjectLiteralExpression(prop.parent)) return false;
  const call = prop.parent.parent;
  if (!call || !ts.isCallExpression(call) || call.arguments[0] !== prop.parent) return false;
  const callee = unwrap(call.expression);
  const routeProp = callee && ts.isPropertyAccessExpression(callee) && callee.name.text === 'handler' ? unwrap(callee.expression) : undefined;
  if (!routeProp || !ts.isPropertyAccessExpression(routeProp) || routeProp.name.text !== 'route') return false;
  const init = unwrap(program.resolve(module, routeProp.expression)?.node);
  return Boolean(init && ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression) && init.expression.name.text === 'matchRoute');
}

const isAsyncFn = node => ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
const isBooleanType = node => Boolean(node?.type && node.type.kind === ts.SyntaxKind.BooleanKeyword);
const hasAssertion = node => { let found = false; walks(node, part => { if (!found && stripAssertion(part)) found = true; }); return found; };

function isEarlyExitGuardCall(call) {
  let cursor = call;
  while (cursor.parent && (transparent(cursor.parent) ||
    ts.isPrefixUnaryExpression(cursor.parent) && cursor.parent.operator === ts.SyntaxKind.ExclamationToken)) cursor = cursor.parent;
  return Boolean(cursor.parent && ts.isIfStatement(cursor.parent) && cursor.parent.expression === cursor && alwaysExits(cursor.parent.thenStatement));
}

function isReadOnlyBodyPredicate(program, { module, node }, argIndex) {
  if (isAsyncFn(node) || !isBooleanType(node) || hasAssertion(node.body)) return false;
  const param = node.parameters[argIndex]?.name;
  if (!param || !ts.isIdentifier(param)) return false;
  let safe = true;
  walks(node.body, part => {
    if (!safe || !(ts.isPropertyAccessExpression(part) || ts.isElementAccessExpression(part))) return;
    if (nameOf(part) !== 'body' || !ts.isIdentifier(unwrap(part.expression)) || unwrap(part.expression).text !== param.text) return;
    const call = part.parent;
    const target = call && ts.isCallExpression(call) ? program.handler(module, call.expression) : undefined;
    const targetParam = target?.node.parameters[call.arguments.indexOf(part)];
    if (!target || isAsyncFn(target.node) || !isBooleanType(target.node) ||
        targetParam?.type?.kind !== ts.SyntaxKind.UnknownKeyword || hasAssertion(target.node.body)) safe = false;
  });
  return safe;
}

function inFlowParent(node, wholeBody) {
  let cursor = node;
  while (cursor.parent && (transparent(cursor.parent) || nullish(cursor.parent) && cursor.parent.left === cursor ||
      wholeBody && ts.isConditionalExpression(cursor.parent) && absenceBodyBranch(cursor.parent, wholeBody) === cursor)) {
    cursor = cursor.parent;
  }
  return cursor;
}

function resolveZod(program, module, raw, seen = new Set()) {
  const node = unwrap(raw);
  if (!node || seen.has(node)) return false;
  seen.add(node);
  const ref = program.resolve(module, node);
  if (ref?.external) return /^zod(?:\/|$)/.test(ref.external.specifier);
  if (ref?.node && ref.node !== node && resolveZod(program, ref.module, ref.node, seen)) return true;
  return (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
    resolveZod(program, module, node.expression, seen);
}

function bindPattern(pattern, field, bind) {
  if (!ts.isObjectBindingPattern(pattern)) return;
  for (const item of pattern.elements) {
    if (ts.isIdentifier(item.name) && nameOf(item.propertyName ?? item.name) === field) bind(item.name.text);
  }
}

const isReference = node => {
  const parent = node.parent;
  return !parent || !(parent.name === node && !ts.isShorthandPropertyAssignment(parent)) &&
    !(ts.isBindingElement(parent) && parent.propertyName === node);
};

function testsSuccess(access) {
  let node = access;
  for (let parent = node.parent; parent; node = parent, parent = node.parent) {
    if (ts.isIfStatement(parent) && parent.expression === node ||
        ts.isConditionalExpression(parent) && parent.condition === node) return true;
    if (!transparent(parent) && !ts.isPrefixUnaryExpression(parent) && !ts.isBinaryExpression(parent)) return false;
  }
  return false;
}

export function auditWriteBody(program, route, add) {
  const visited = new Map();
  function check({ module, node }, position, mode = 'request') {
    const parameter = node.parameters[position]?.name;
    if (!parameter) return false;
    const slots = visited.get(node) ?? new Map();
    const slot = mode + ':' + position;
    if (slots.has(slot)) return slots.get(slot);
    slots.set(slot, false);
    visited.set(node, slots);
    const requests = new Set(), bodies = new Set();
    let destructured = false;
    const bindBody = name => { bodies.add(name); destructured = true; };
    if (mode === 'body') {
      if (!ts.isIdentifier(parameter)) return false;
      bindBody(parameter.text);
    } else if (ts.isIdentifier(parameter)) requests.add(parameter.text);
    else { bindPattern(parameter, 'body', bindBody); bindPattern(parameter, 'rawRequest', name => requests.add(name)); }
    const readsRequest = raw => {
      const value = unwrap(raw);
      return Boolean(value && (ts.isIdentifier(value) ? requests.has(value.text)
        : (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) &&
          ['rawRequest', 'request'].includes(nameOf(value)) && readsRequest(value.expression)));
    };
    const readsBody = raw => {
      const value = unwrap(raw);
      return Boolean(value && (ts.isIdentifier(value) ? bodies.has(value.text)
        : (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) &&
          nameOf(value) === 'body' && readsRequest(value.expression)));
    };
    const wholeBody = raw => {
      const value = unwrap(raw);
      if (!value) return false;
      if (readsBody(value) || nullish(value) && wholeBody(value.left)) return true;
      const branch = absenceBodyBranch(value, wholeBody);
      return Boolean(branch && wholeBody(branch));
    };

    walks(node.body, part => {
      if (!ts.isVariableDeclaration(part) || !part.initializer) return;
      if (readsRequest(part.initializer)) {
        if (ts.isIdentifier(part.name)) requests.add(part.name.text);
        else { bindPattern(part.name, 'body', bindBody); bindPattern(part.name, 'rawRequest', name => requests.add(name)); }
      } else if (ts.isIdentifier(part.name) && wholeBody(part.initializer)) bodies.add(part.name.text);
    });

    let validated = false;
    const input = [], asserted = new Set(), calls = [], checkedResults = new Set();
    walks(node.body, part => {
      if (stripAssertion(part) && wholeBody(part.expression) && part.type.kind !== ts.SyntaxKind.UnknownKeyword) asserted.add(part);
      if ((ts.isPropertyAccessExpression(part) || ts.isElementAccessExpression(part)) &&
          nameOf(part) === 'success' && ts.isIdentifier(part.expression) && testsSuccess(part)) checkedResults.add(part.expression.text);
      if (readsBody(part) && (ts.isIdentifier(part) && isReference(part) ||
        ts.isPropertyAccessExpression(part) || ts.isElementAccessExpression(part))) input.push(part);
      if (ts.isCallExpression(part)) calls.push(part);
    });

    function parser(part, argument) {
      const callee = part.expression;
      if (!ts.isPropertyAccessExpression(callee)) return false;
      const method = callee.name.text;
      if (!['parse', 'safeParse', 'parseAsync', 'safeParseAsync'].includes(method)) return false;
      if (part.arguments[0] !== argument || !wholeBody(argument) || !resolveZod(program, module, callee.expression)) return false;
      if (!method.startsWith('safe')) return true;
      const output = inFlowParent(ts.isAwaitExpression(part.parent) ? part.parent : part, wholeBody).parent;
      return ts.isReturnStatement(output) || ts.isVariableDeclaration(output) && ts.isIdentifier(output.name) && checkedResults.has(output.name.text);
    }

    function hasDominatingBinaryGuard() {
      if (asserted.size || !input.length) return false;
      const insideRange = (entry, target) => entry.getStart(module.source) >= target.getStart(module.source) && entry.getEnd() <= target.getEnd();
      if (ts.isBlock(node.body)) {
        for (const stmt of node.body.statements) {
          if (ts.isIfStatement(stmt) && alwaysExits(stmt.thenStatement) &&
              isNegatedBinaryGuard(program, module, stmt.expression, wholeBody) &&
              input.every(entry => insideRange(entry, stmt.expression) || entry.getStart(module.source) >= stmt.getEnd())) return true;
        }
      }
      let guarded = false;
      walks(node.body, part => {
        if (!guarded && ts.isIfStatement(part) && isBinaryGuard(program, module, part.expression, wholeBody) &&
            input.every(entry => insideRange(entry, part.expression) || insideRange(entry, part.thenStatement))) guarded = true;
      });
      return guarded;
    }

    const rawUses = [];
    for (const entry of input) {
      const item = inFlowParent(entry, wholeBody), parent = item.parent;
      if (isPluginRouteForward(program, module, item)) { validated = true; continue; }
      if (ts.isCallExpression(parent)) {
        const helper = program.handler(module, parent.expression);
        if (parser(parent, item) || helper && check(helper, parent.arguments.indexOf(item), 'body')) { validated = true; continue; }
      }
      if (ts.isVariableDeclaration(parent) && parent.initializer === item && ts.isIdentifier(parent.name) && bodies.has(parent.name.text)) continue;
      if (ts.isTypeOfExpression(parent) || ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) continue;
      if (parent && absenceCheck(parent, wholeBody)) continue;
      rawUses.push(entry);
    }
    const binaryGuarded = hasDominatingBinaryGuard();
    const valid = (binaryGuarded || validated && !rawUses.length) && !asserted.size;
    slots.set(slot, valid);
    if (mode === 'request') {
      for (const part of asserted) add('request-body-cast', module, part, 'request body assertion bypasses validation');
      if (!binaryGuarded && (destructured || input.length) && (!validated || rawUses.length)) {
        add('write-body-zod', module, rawUses[0] ?? input[0] ?? parameter, 'pass the entire body through Zod and use the validated result');
      }
      for (const call of calls) {
        const helper = program.handler(module, call.expression);
        if (!helper) continue;
        call.arguments.forEach((arg, index) => {
          if (readsRequest(arg) && !(isEarlyExitGuardCall(call) && isReadOnlyBodyPredicate(program, helper, index))) check(helper, index);
        });
      }
    }
    return valid;
  }
  check(route, 0);
}
