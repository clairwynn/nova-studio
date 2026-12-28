import fs from 'node:fs';
import path from 'node:path';
import { isBuiltin } from 'node:module';
import ts from 'typescript';

const ALLOWED_RUNTIME = new Set(['react', 'react-dom', 'lucide-react', '@stelaxis/ui', '@stelaxis/plugin-sdk']);
const ALLOWED_DEV = new Set(['esbuild', 'vitest', 'typescript', 'tsx', '@types/node', '@types/react', '@types/react-dom']);
const CODE_EXTENSION = /\.(?:c?m?js|jsx|[cm]?ts|tsx)$/i;
const PRODUCT_EXTENSION = /\.m?js$/i;
const IGNORED_DIRS = new Set(['node_modules', '.git', '.cache', '.pnpm-store', 'coverage']);
const MANIFEST_FILE = 'stelaxis.plugin.json';
const MAX_TREE_DEPTH = 20;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const NON_RELEASE_DIR = /^(?:(?:node_modules|bower_components|vendors?|deps|dependencies)(?:[._-].*)?|dev|coverage|tests?|specs?|fixtures?|__tests__|debug.*|logs?|tmp|temp)$/i;
const NON_RELEASE_ENTRY = /(?:^|[._-])(?:test|spec|debug|trace|coverage)(?:[._-]|$)/i;
const CREDENTIAL_KEY = /(?:^|_)(?:oauth(?:_?2)?|token|tokens|secret|secrets|password|passwd|pwd|credential|credentials|authorization|cookie|bearer|api_?key|private_?key)(?:_|$)/i;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9a-zA-Z-]*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|[0-9a-zA-Z-]*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const EXTERNAL_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;

export { MANIFEST_FILE, MAX_FILE_BYTES };

export function archiveName(name) {
  const clean = name.replaceAll('\\', '/').replace(/\/$/, '');
  const parts = clean.split('/');
  const illegal = parts.some((part) => !part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part)
    || /[. ]$/.test(part) || WINDOWS_DEVICE.test(part));
  if (illegal || parts.length > MAX_TREE_DEPTH || clean.length > 240) {
    throw new Error('压缩包或产物包含非法路径');
  }
  return clean;
}

function checkedFile(root, key, remaining = MAX_FILE_BYTES) {
  let target = root;
  const segments = key.split('/');
  for (const [index, segment] of segments.entries()) {
    target = path.join(target, segment);
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error('插件不能包含符号链接: ' + key);
    if (index + 1 < segments.length) {
      if (!stat.isDirectory()) throw new Error('无效的插件目录: ' + key);
    } else {
      if (!stat.isFile()) throw new Error('无效的插件文件: ' + key);
      if (stat.size > remaining) throw new Error('插件目录累计体积超过限制');
    }
  }
  const data = fs.readFileSync(target);
  if (data.length > remaining) throw new Error('插件目录累计体积超过限制');
  return data;
}

function parseJson(data, name) {
  try {
    return JSON.parse(data.toString('utf8').replace(/^\uFEFF/u, ''));
  } catch {
    throw new Error('无效的 JSON 文件: ' + name);
  }
}

function credentialKey(key) {
  return CREDENTIAL_KEY.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^a-z0-9]+/gi, '_'));
}

function rejectUnknownKeys(raw, parsed) {
  if (raw === null || typeof raw !== 'object') return;
  for (const key of Object.keys(raw)) {
    if (parsed === null || typeof parsed !== 'object' || !Object.hasOwn(parsed, key)) {
      throw new Error('清单包含未声明的字段');
    }
    rejectUnknownKeys(raw[key], parsed[key]);
  }
}

export function validateManifest(data, schema) {
  assertProductHygiene(data, MANIFEST_FILE);
  const raw = parseJson(data, MANIFEST_FILE);
  const result = schema.safeParse(raw);
  if (!result.success) {
    const fields = result.error.issues.map((issue) => issue.path.join('.') || 'manifest');
    throw new Error('无效的插件清单: ' + [...new Set(fields)].join(', '));
  }
  rejectUnknownKeys(raw, result.data);
  const manifest = result.data;
  if (!EXTERNAL_ID.test(manifest.id) || manifest.id.startsWith('stelaxis.')) {
    throw new Error('外部插件 ID 必须采用 vendor.name 且不能使用官方前缀 stelaxis.');
  }
  if (!SEMVER.test(manifest.version)) throw new Error('插件版本必须是有效的 SemVer');
  if (!manifest.entry.server && !manifest.entry.client) throw new Error('插件缺少有效入口');
  if (manifest.contributes.settings.some((field) => (field.type === 'password' || field.secret || credentialKey(field.key))
      && field.defaultValue !== undefined && field.defaultValue !== '')) {
    throw new Error('插件清单不能为秘密字段提供默认值');
  }
  return manifest;
}

function refersToAllowedPackage(specifier, allowed) {
  const parts = specifier.split('/');
  const name = parts[0]?.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return allowed.has(name);
}

function checkPackage(data, manifest) {
  if (!data) return;
  const pkg = parseJson(data, 'package.json');
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)
      || pkg.name !== manifest.id || pkg.version !== manifest.version) {
    throw new Error('package.json 的名称与版本必须和插件清单一致');
  }
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
    if (!Object.hasOwn(pkg, field)) continue;
    const deps = pkg[field];
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) throw new Error('无效的依赖声明');
    for (const [name, version] of Object.entries(deps)) {
      if (!(ALLOWED_RUNTIME.has(name) || (field === 'devDependencies' && ALLOWED_DEV.has(name)))
          || typeof version !== 'string' || /^(?:npm:|file:|link:|portal:|workspace:|\.?\.?[/\\]|[a-z]+:\/\/)/i.test(version)) {
        throw new Error('外部插件声明了不受支持的依赖: ' + name);
      }
    }
  }
  if (Object.hasOwn(pkg, 'bundledDependencies') || Object.hasOwn(pkg, 'bundleDependencies')) {
    throw new Error('插件包不可包含打包依赖目录');
  }
}

function referenceList(data, file, rejectLiteralCredentials = false) {
  const sf = ts.createSourceFile(file, data.toString('utf8'), ts.ScriptTarget.Latest, true);
  if (sf.parseDiagnostics.length) throw new Error('无法解析插件源码或产物: ' + file);
  const references = [];
  function accept(node) {
    if (!node) return;
    if (!ts.isStringLiteralLike(node)) throw new Error('含无法静态验证的动态模块引用: ' + file);
    references.push(node.text);
  }
  function visit(node) {
    const assignment = ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) ? [node.name, node.initializer]
      : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        ? [ts.isPropertyAccessExpression(node.left) ? node.left.name : node.left, node.right] : null;
    if (rejectLiteralCredentials && assignment) {
      const [key, value] = assignment;
      if (value && ts.isStringLiteralLike(value) && value.text.trim() && value.text !== '__REDACTED__'
          && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && credentialKey(key.text)) {
        throw new Error('产物疑似含凭据: ' + file);
      }
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      accept(node.moduleSpecifier);
    } else if (ts.isExternalModuleReference(node)) {
      accept(node.expression);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      if (!node.arguments[0]) throw new Error('含空模块引用: ' + file);
      accept(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  for (const ref of sf.referencedFiles) references.push(ref.fileName);
  for (const ref of sf.typeReferenceDirectives) references.push('@types/' + ref.fileName);
  return references;
}

function relativeReference(file, specifier) {
  if (specifier.includes('\\') || /[#?%\0]/.test(specifier)) throw new Error('不安全的模块引用: ' + file);
  return archiveName(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
}

function sourceReferences(root, budget, item = '', depth = 0) {
  if (depth > MAX_TREE_DEPTH) throw new Error('插件目录层级过深');
  const current = item ? path.join(root, item) : root;
  for (const ent of fs.readdirSync(current, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(ent.name)) continue;
    const key = item ? item + '/' + ent.name : ent.name;
    if (ent.isSymbolicLink()) throw new Error('插件不能包含符号链接: ' + key);
    if (ent.name.startsWith('.')) continue;
    if (ent.isDirectory()) {
      sourceReferences(root, budget, key, depth + 1);
    } else if (key.startsWith('src/') && CODE_EXTENSION.test(key)) {
      const data = checkedFile(root, key, budget.remaining);
      budget.remaining -= data.length;
      for (const specifier of referenceList(data, key)) {
        if (/^\.\.?(?:\/|$)/.test(specifier)) relativeReference(key, specifier);
        else if (!isBuiltin(specifier) && !refersToAllowedPackage(specifier, ALLOWED_RUNTIME)
          && !refersToAllowedPackage(specifier, ALLOWED_DEV)) {
          throw new Error('插件源码依赖了宿主内部、其他插件或未支持的模块: ' + key);
        }
      }
    }
  }
}

function assertProductHygiene(data, key) {
  const text = data.toString('utf8');
  if (/sourceMappingURL\s*=\s*data:/i.test(text)) throw new Error('产物不可包含内联源码地图: ' + key);
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)
    || /\b(?:ghp_[a-zA-Z0-9]{30,}|hf_[a-zA-Z0-9]{25,}|ya29\.[a-zA-Z0-9._-]{12,})\b/.test(text)
    || /(?:^|[^a-z0-9])1\/\/[a-zA-Z0-9._-]{12,}\b/i.test(text)
    || /\bBearer\s+[a-zA-Z0-9._~+/=-]{8,}\b/i.test(text)
    || /["'\x60][a-z0-9_-]{0,40}(?:oauth(?:2)?|refresh[_-]?token|access[_-]?token)[a-z0-9_-]{0,40}[_-](?:marker|sentinel|testvalue)[a-z0-9_-]{0,40}["'\x60]/i.test(text)) {
    throw new Error('产物疑似含凭据: ' + key);
  }
}

export function collectRuntime(manifest, getFile, limit = MAX_FILE_BYTES) {
  const files = new Map();
  let remaining = limit;
  for (const target of ['server', 'client']) {
    const rel = manifest.entry[target];
    if (!rel) continue;
    const key = archiveName(rel.replace(/^\.\//, ''));
    const segments = key.split('/');
    const fileName = segments.pop();
    if (!PRODUCT_EXTENSION.test(key) || NON_RELEASE_ENTRY.test(fileName) || fileName.startsWith('.')
        || segments.some((part) => part.startsWith('.') || NON_RELEASE_DIR.test(part))) {
      throw new Error('插件发布入口必须是正式 ESM，不能在依赖或调试目录: ' + key);
    }
    const data = files.get(key) ?? getFile(key, remaining);
    if (!data || data.length === 0) throw new Error('缺少或为空的运行产物: ' + key);
    if (!files.has(key)) {
      remaining -= data.length;
      if (remaining < 0) throw new Error('插件目录累计体积超过限制');
    }
    assertProductHygiene(data, key);
    for (const specifier of referenceList(data, key, true)) {
      if (target !== 'server' || !isBuiltin(specifier)) {
        throw new Error('产物包含未打包的模块引用，服务端和客户端必须分别编译为单文件 ESM: ' + key);
      }
    }
    files.set(key, data);
  }
  if ([...files.keys()].some((file) => /\.js$/i.test(file))) {
    const moduleFormat = Buffer.from('{"type":"module"}\n');
    if (moduleFormat.length > remaining) throw new Error('插件目录累计体积超过限制');
    files.set('package.json', moduleFormat);
  }
  return files;
}

export function readPluginDirectory(directory, schema, maxExpandedBytes = MAX_FILE_BYTES) {
  const root = path.resolve(directory);
  const status = fs.lstatSync(root);
  if (status.isSymbolicLink() || !status.isDirectory()) throw new Error('需要真实的插件目录');
  const manifest = validateManifest(checkedFile(root, MANIFEST_FILE, maxExpandedBytes), schema);
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  if (manifestBytes.length > maxExpandedBytes) throw new Error('插件目录累计体积超过限制');
  const hasPackage = fs.readdirSync(root).includes('package.json');
  if (hasPackage) checkPackage(checkedFile(root, 'package.json'), manifest);
  sourceReferences(root, { remaining: MAX_FILE_BYTES });
  const files = collectRuntime(manifest, (key, remaining) => checkedFile(root, key, remaining), maxExpandedBytes - manifestBytes.length);
  files.set(MANIFEST_FILE, manifestBytes);
  return { manifest, files };
}
