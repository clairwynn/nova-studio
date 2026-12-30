import ts from 'typescript';
import { nameOf, staticText, unwrap } from './audit-ast-helpers.mjs';

const verbs = new Set(['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE', 'ALL']);
const reads = new Set(['GET', 'HEAD', 'OPTIONS']);

function ownProperty(object, name) {
  const item = object.properties.findLast(entry => entry.name && nameOf(entry.name) === name);
  if (!item) return undefined;
  if (ts.isPropertyAssignment(item)) return item.initializer;
  if (ts.isShorthandPropertyAssignment(item)) return item.name;
  return item;
}

function methodNames(expression, bindings) {
  return staticText(expression, bindings).flatMap(value => value.trim().toUpperCase().split(/\s+/u)).filter(Boolean);
}

function descriptor(program, module, raw, seen = new Set()) {
  const node = unwrap(raw);
  if (!node || seen.has(node)) return undefined;
  seen.add(node);
  if (!ts.isObjectLiteralExpression(node)) {
    const found = program.resolve(module, node);
    return found?.node && found.node !== node ? descriptor(program, found.module, found.node, seen) : undefined;
  }
  const spreads = node.properties.filter(ts.isSpreadAssignment);
  const inherited = spreads.slice().reverse().map(entry => descriptor(program, module, entry.expression, seen)).find(Boolean);
  const handler = ownProperty(node, 'handler');
  const method = ownProperty(node, 'method');
  const url = ownProperty(node, 'url') ?? ownProperty(node, 'path');
  if ((!handler && !inherited) || (!spreads.length && (!method || !url))) return undefined;
  const methods = methodNames(method, module.bindings);
  return {
    module: handler ? module : inherited.module,
    handler: handler ?? inherited.handler,
    write: method ? methods.length === 0 || methods.some(verb => !reads.has(verb)) : inherited?.write ?? true,
  };
}

function inside(node, visitor) {
  visitor(node);
  ts.forEachChild(node, part => inside(part, visitor));
}

function owningFunction(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return parent;
  }
  return undefined;
}

export function createRouteShapes(program) {
  const wrappers = new Map();
  function wrapperInfo(bound) {
    if (wrappers.has(bound.node)) return wrappers.get(bound.node);
    const params = bound.node.parameters.map(parameter => ts.isIdentifier(parameter.name) ? parameter.name.text : '');
    const descriptors = new Set(), callbacks = new Set();
    inside(bound.node.body, node => {
      if (!ts.isCallExpression(node) || nameOf(node.expression) !== 'registerRoute' ||
          owningFunction(node) !== bound.node) return;
      const arg = unwrap(node.arguments[0]);
      if (!arg) return;
      function collectDescriptor(value) {
        if (ts.isIdentifier(value)) {
          const index = params.indexOf(value.text);
          if (index >= 0) { descriptors.add(index); return; }
          const found = program.resolve(bound.module, value)?.node;
          if (found && ts.isObjectLiteralExpression(found)) collectDescriptor(found);
        }
        if (ts.isObjectLiteralExpression(value)) {
          for (const property of value.properties) {
            if (ts.isSpreadAssignment(property) && ts.isIdentifier(property.expression) &&
                params.includes(property.expression.text)) descriptors.add(params.indexOf(property.expression.text));
          }
        }
      }
      collectDescriptor(arg);
      const shape = descriptor(program, bound.module, arg);
      const handler = shape && program.handler(shape.module, shape.handler);
      if (!handler || handler.module !== bound.module) return;
      inside(handler.node.body, part => {
        if (!ts.isCallExpression(part) || !ts.isIdentifier(part.expression) ||
            owningFunction(part) !== handler.node) return;
        const index = params.indexOf(part.expression.text);
        if (index >= 0) callbacks.add(index);
      });
    });
    const result = { descriptors, callbacks };
    wrappers.set(bound.node, result);
    return result;
  }

  return function shapes(node, module) {
    if (!ts.isCallExpression(node)) return [];
    const method = nameOf(node.expression);
    if (method === 'registerRoute' || method === 'route') {
      const shape = descriptor(program, module, node.arguments[0]);
      if (shape) return [shape];
    }
    const argument = node.arguments[0];
    if (!argument) return [];
    const obj = node.arguments.length === 1 ? descriptor(program, module, argument) : undefined;
    const methods = node.arguments.length >= 3 &&
      staticText(node.arguments[1], module.bindings).some(value => value.startsWith('/'))
      ? methodNames(argument, module.bindings) : [];
    const methodAndPath = methods.some(verb => verbs.has(verb));
    if (obj || methodAndPath) {
      const wrapper = program.handler(module, node.expression);
      if (wrapper) {
        const info = wrapperInfo(wrapper);
        if (obj && info.descriptors.has(0)) return [obj];
        if (methodAndPath && info.callbacks.size) {
          const write = methods.some(verb => !reads.has(verb));
          return Array.from(info.callbacks, index => ({ module, handler: node.arguments[index], write }));
        }
      }
    }
    const upper = method.toUpperCase();
    if (node.arguments.length < 2 || !verbs.has(upper) || !hasRoutePath(program, module, argument)) return [];
    return [{ module, write: !reads.has(upper), handler: node.arguments.at(-1) }];
  };
}

function hasRoutePath(program, module, raw) {
  const node = unwrap(raw);
  if (!node) return false;
  if (staticText(node, module.bindings).some(value => value.startsWith('/'))) return true;
  const target = ts.isIdentifier(node) ? { variable: node.text, property: undefined }
    : ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
      ? { variable: node.expression.text, property: node.name.text } : undefined;
  if (!target) return false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!ts.isForOfStatement(parent) || !ts.isVariableDeclarationList(parent.initializer)) continue;
    const decl = parent.initializer.declarations[0];
    if (!decl || !ts.isIdentifier(decl.name) || decl.name.text !== target.variable) continue;
    const iter = unwrap(parent.expression);
    const resolved = iter && ts.isIdentifier(iter) ? program.resolve(module, iter)?.node : iter;
    const list = unwrap(resolved);
    if (!list || !ts.isArrayLiteralExpression(list)) return false;
    return list.elements.some(element => {
      const entry = unwrap(element);
      if (!entry) return false;
      const value = target.property
        ? (ts.isObjectLiteralExpression(entry) ? ownProperty(entry, target.property) : undefined)
        : entry;
      return Boolean(value && staticText(value, module.bindings).some(text => text.startsWith('/')));
    });
  }
  return false;
}
