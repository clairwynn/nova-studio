import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile } from './desktop-runtime-assets.mjs';

import { trainingDataSource } from './desktop-plugin-resources.mjs';

const RUNTIME_NAME = 'stelaxis-runtime';
const GENERATED_PATH = /^\.stelaxis-stage-[A-Za-z0-9]+$/;
const WINDOWS_PERSONAL_PATH = /[A-Z]:[/\\]+(?:Users|Documents and Settings)[/\\]+[^/\\\s"'\x60*<>]+[/\\]+/i;
const EMBEDDED_CREDENTIAL = /\b(?:ya29\.[A-Za-z0-9._-]{12,}|hf_[A-Za-z0-9]{25,}|ghp_[A-Za-z0-9]{30,})\b|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u;
const FORBIDDEN_PATH = /(?:^|\/)(?:node_modules|\.git|\.env|data|tests?|__pycache__)(?:\/|$)|\.(?:pdb|map|pyc|log|bak|db|sqlite|pem|key|tmp)$/i;
const MAP_LINE = /^[ \t]*(?:\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*|\/\*[#@][ \t]*sourceMappingURL=[^\r\n]*?\*\/)[ \t]*(?:\r?\n|$)/gm;

const sameLocation = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

function existingRuntime(target) {
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('目标 runtime 不是安全目录');
  const marker = path.join(target, 'package.json');
  const markerStat = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (!markerStat?.isFile() || markerStat.isSymbolicLink() || readJsonFile(marker, 'runtime/package.json').name !== RUNTIME_NAME) {
    throw new Error('目标目录不是已有 Stelaxis runtime，禁止覆盖');
  }
  return true;
}

export function checkedOutput(requested) {
  const target = path.resolve(requested);
  const parent = path.dirname(target);
  if (path.basename(target).toLowerCase() !== 'runtime' || parent === target) {
    throw new Error('输出必须是命名为 runtime 的独立目录');
  }
  let existingParent = parent;
  while (!fs.existsSync(existingParent)) {
    const ancestor = path.dirname(existingParent);
    if (ancestor === existingParent) throw new Error('runtime 所在磁盘不可用');
    existingParent = ancestor;
  }
  if (!sameLocation(fs.realpathSync(existingParent), existingParent)) throw new Error('runtime 父目录不得经过符号链接');
  fs.mkdirSync(parent, { recursive: true });
  if (!sameLocation(fs.realpathSync(parent), parent)) throw new Error('runtime 父目录不得经过符号链接');
  existingRuntime(target);
  return target;
}

function protectWork(pathToWork, parent) {
  const resolved = fs.realpathSync(pathToWork);
  if (!sameLocation(pathToWork, resolved) || !sameLocation(path.dirname(resolved), parent)
      || !GENERATED_PATH.test(path.basename(resolved))) {
    throw new Error('临时 staging 目录身份已改变');
  }
}

export async function atomicRuntime(requested, populate) {
  const target = checkedOutput(requested);
  const parent = path.dirname(target);
  const work = fs.mkdtempSync(path.join(parent, '.stelaxis-stage-'));
  const staged = path.join(work, 'next-runtime');
  const previous = path.join(work, 'previous-runtime');
  let preserveWork = false;
  try {
    protectWork(work, parent);
    fs.mkdirSync(staged);
    const report = await populate(staged);
    protectWork(work, parent);
    const hadRuntime = existingRuntime(target);
    if (hadRuntime) fs.renameSync(target, previous);
    try {
      fs.renameSync(staged, target);
    } catch (error) {
      if (hadRuntime) {
        try {
          if (fs.existsSync(target)) throw new Error('发布时目标目录被占用');
          fs.renameSync(previous, target);
        } catch {
          preserveWork = true;
          throw new Error('runtime 发布失败，原版已保留于 ' + previous);
        }
      }
      throw error;
    }
    return report;
  } finally {
    if (!preserveWork) {
      protectWork(work, parent);
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
}

export function writeRuntimeFile(stage, rel, source) {
  const output = path.join(stage, rel);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  if (/\.(?:m?js|css)$/i.test(rel)) {
    const original = fs.readFileSync(source, 'utf8');
    fs.writeFileSync(output, original.replace(MAP_LINE, ''), { flag: 'wx' });
  } else {
    fs.copyFileSync(source, output, fs.constants.COPYFILE_EXCL);
  }
}

export function stagePackageMarker(stage, version) {
  const marker = { name: RUNTIME_NAME, version, private: true, type: 'module' };
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(marker, null, 2) + '\n', { flag: 'wx' });
}

export function inspectStage(stage, expected, sensitivePaths) {
  const markers = sensitivePaths.filter((value) => typeof value === 'string' && value.length >= 3)
    .flatMap((value) => [value, value.replaceAll('\\', '/'), value.replaceAll('\\', '\\\\')])
    .map((value) => Buffer.from(value, 'utf8'));
  const files = new Set();
  function visit(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      const rel = path.relative(stage, full).split(path.sep).join('/');
      const stat = fs.lstatSync(full);
      if ((FORBIDDEN_PATH.test(rel) && !trainingDataSource(rel, stat.isDirectory())) || stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
        throw new Error('不允许的 runtime 资源 ' + rel);
      }
      if (stat.isDirectory()) {
        visit(full);
      } else {
        if (!expected.has(rel) || stat.size === 0) throw new Error('未知或为空的 runtime 文件 ' + rel);
        files.add(rel);
        if (rel === 'node.exe') continue;
        const data = fs.readFileSync(full);
        const text = data.toString('utf8');
        if (markers.some((needle) => data.includes(needle))
            || WINDOWS_PERSONAL_PATH.test(text) || EMBEDDED_CREDENTIAL.test(text)
            || /(?:\/\/[#@]|\/\*[#@])\s*sourceMappingURL\s*=/.test(text)) {
          throw new Error('runtime 可能包含本机路径、秘密或调试信息 ' + rel);
        }
      }
    }
  }
  visit(stage);
  if (files.size !== expected.size) throw new Error('runtime 资源不完整');
  return [...files].sort();
}
