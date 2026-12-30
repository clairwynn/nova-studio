import path from 'node:path';
import ts from 'typescript';
import { nameOf, sourceBindings, unwrap } from './audit-ast-helpers.mjs';
import { auditWriteBody } from './audit-route-body.mjs';
import { createRouteShapes } from './audit-route-shapes.mjs';
const hostPackages = {
  '@stelaxis/core': 'packages/core/src/index.ts',
  '@stelaxis/plugin-sdk': 'packages/plugin-sdk/src/index.ts',
  '@stelaxis/ui': 'packages/ui/src/index.ts',
};
const io = new Map([
  ['readSync', 'fs'], ['readFileSync', 'fs'], ['copyFileSync', 'fs'], ['cpSync', 'fs'],
  ['readdirSync', 'fs'], ['inflateRawSync', 'zlib'],
]);

export const isHandler = node => Boolean(node && ts.isFunctionLike(node) && node.body);

function localNames(statements, exported = false) {
  const symbols = new Map();
  for (const item of statements ?? []) {
    const mods = ts.canHaveModifiers(item) ? ts.getModifiers(item) ?? [] : [];
    if (exported && !mods.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isVariableStatement(item)) {
      for (const entry of item.declarationList.declarations) {
        if (ts.isIdentifier(entry.name) && entry.initializer) symbols.set(entry.name.text, entry.initializer);
      }
    } else if (ts.isFunctionDeclaration(item) && item.body) {
      if (item.name) symbols.set(item.name.text, item);
      if (exported && mods.some(mod => mod.kind === ts.SyntaxKind.DefaultKeyword)) symbols.set('default', item);
    }
  }
  return symbols;
}

function importNames(source) {
  const symbols = new Map();
  for (const item of source.statements) {
    if (!ts.isImportDeclaration(item) || !ts.isStringLiteral(item.moduleSpecifier)) continue;
    const specifier = item.moduleSpecifier.text, clause = item.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) symbols.set(clause.name.text, { specifier, name: 'default' });
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) symbols.set(bindings.name.text, { specifier, name: '*' });
    else if (bindings) for (const entry of bindings.elements) {
      if (!entry.isTypeOnly) symbols.set(entry.name.text, { specifier, name: (entry.propertyName ?? entry.name).text });
    }
  }
  return symbols;
}

function createProgram(sources) {
  const cache = new Map();
  const blockNames = new WeakMap();
  function moduleAt(file) {
    if (cache.has(file)) return cache.get(file);
    if (!sources.has(file)) return undefined;
    const source = ts.createSourceFile(file, sources.get(file), ts.ScriptTarget.Latest, true);
    const module = { file, source, locals: localNames(source.statements), exports: localNames(source.statements, true), imports: importNames(source), bindings: sourceBindings(source) };
    cache.set(file, module);
    return module;
  }
  function importedFile(module, specifier) {
    if (hostPackages[specifier] && Object.hasOwn(hostPackages, specifier)) return moduleAt(hostPackages[specifier]);
    if (!specifier.startsWith('.')) return undefined;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(module.file), specifier));
    const stem = resolved.replace(/\.(?:[cm]?js|jsx)$/i, '');
    return [resolved, stem + '.ts', stem + '.tsx', stem + '/index.ts'].map(moduleAt).find(Boolean);
  }
  function exported(module, name, seen) {
    const key = module.file + ':' + name;
    if (seen.has(key)) return undefined;
    seen.add(key);
    if (module.exports.has(name)) return { module, node: module.exports.get(name) };
    for (const record of module.source.statements) {
      if (ts.isExportAssignment(record) && name === 'default') return { module, node: record.expression };
      if (!ts.isExportDeclaration(record) || record.isTypeOnly) continue;
      const next = record.moduleSpecifier && ts.isStringLiteral(record.moduleSpecifier)
        ? importedFile(module, record.moduleSpecifier.text) : undefined;
      if (record.exportClause && ts.isNamedExports(record.exportClause)) {
        const match = record.exportClause.elements.find(symbol => !symbol.isTypeOnly && symbol.name.text === name);
        if (!match) continue;
        const original = (match.propertyName ?? match.name).text;
        if (next) {
          const entry = exported(next, original, seen);
          if (entry) return entry;
        } else if (module.locals.has(original)) return { module, node: module.locals.get(original) };
      } else if (next && !record.exportClause) {
        const entry = exported(next, name, seen);
        if (entry) return entry;
      }
    }
    return undefined;
  }
  function resolve(module, raw) {
    const node = unwrap(raw);
    if (!node) return undefined;
    if (ts.isIdentifier(node)) {
      for (let current = node.parent; current && current !== module.source; current = current.parent) {
        if (ts.isBlock(current)) {
          if (!blockNames.has(current)) blockNames.set(current, localNames(current.statements));
          const local = blockNames.get(current).get(node.text);
          if (local) return { module, node: local };
        }
      }
      if (module.locals.has(node.text)) return { module, node: module.locals.get(node.text) };
      if (module.imports.has(node.text)) {
        const ref = module.imports.get(node.text);
        const target = importedFile(module, ref.specifier);
        return target ? exported(target, ref.name, new Set()) : { module, external: ref };
      }
      const local = module.bindings.get(node.text);
      return local ? { module, node: local } : undefined;
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const ref = module.imports.get(node.expression.text);
      if (!ref || !['*', 'default'].includes(ref.name)) return undefined;
      const target = importedFile(module, ref.specifier);
      return target ? exported(target, node.name.text, new Set()) : { module, external: { ...ref, name: node.name.text } };
    }
    return { module, node };
  }
  const program = { moduleAt, resolve, handler: (module, raw) => resolveHandler(program, module, raw) };
  return program;
}

function resolveHandler(program, module, raw, seen = new Set()) {
  const node = unwrap(raw);
  if (!node || seen.has(node)) return undefined;
  if (isHandler(node)) return { module, node };
  seen.add(node);
  const found = program.resolve(module, node);
  return found?.node && found.node !== node ? resolveHandler(program, found.module, found.node, seen) : undefined;
}

function heavyCall(program, module, node) {
  const callee = unwrap(node.expression);
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(callee) &&
      ts.isPropertyAccessExpression(callee.expression) && callee.expression.name.text === 'sync') {
    const receiver = callee.expression.expression;
    const binding = program.resolve(module, receiver);
    if (binding?.external?.specifier === 'pngjs' || !binding && nameOf(receiver) === 'PNG') return 'PNG.sync.' + callee.name.text;
  }
  const binding = program.resolve(module, callee);
  const origin = binding?.external;
  const symbol = origin?.name ?? nameOf(callee);
  const specifier = origin?.specifier.replace(/^node:/, '');
  if (ts.isNewExpression(node) && (specifier === 'adm-zip' || !binding && symbol === 'AdmZip')) return 'new AdmZip';
  const native = io.get(symbol);
  if (!native || ts.isNewExpression(node)) return undefined;
  if (specifier === native || !binding && (
    ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) && nameOf(callee.expression) === native
  )) return symbol;
  return undefined;
}

export function auditRoutes(sources, add) {
  const program = createProgram(sources);
  const shapes = createRouteShapes(program);
  function findHeavy(bound, origin, visited) {
    if (!bound || visited.has(bound.node)) return;
    const { module, node } = bound;
    visited.add(node);
    function visit(part) {
      if (ts.isCallExpression(part) || ts.isNewExpression(part)) {
        const operation = heavyCall(program, module, part);
        if (operation) add('sync-route-io', module, part, operation + ' via ' + origin);
        if (ts.isCallExpression(part)) findHeavy(resolveHandler(program, module, part.expression), origin, visited);
      }
      if (ts.isFunctionDeclaration(part)) return;
      ts.forEachChild(part, visit);
    }
    visit(node.body);
  }
  for (const [file, text] of sources) {
    if (!/\b(?:registerRoute|route|get|head|options|post|put|patch|delete|all)\s*\(|["'](?:GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE|ALL)["']/u.test(text)) continue;
    const module = program.moduleAt(file);
    function find(node) {
      for (const shape of shapes(node, module)) {
        const handler = resolveHandler(program, shape.module, shape.handler);
        if (!handler) continue;
        findHeavy(handler, file, new Set());
        if (shape.write && (file.startsWith('plugins/') || file.startsWith('apps/server/src/'))) {
          auditWriteBody(program, handler, add);
        }
      }
      ts.forEachChild(node, find);
    }
    find(module.source);
  }
}
