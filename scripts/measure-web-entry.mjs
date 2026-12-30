import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const limitBytes = 150_000;
const targetBytes = 135_000;
const gzipBytes = bytes => gzipSync(bytes, { level: 9 }).length;
const script = /\.m?js$/i;

function relativeUrl(url) {
  const file = url.split(/[?#]/, 1)[0].replace(/^(?:\.\/|\/)/, '');
  if (!file || !/^[\w./-]+$/.test(file) || file.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Invalid or external web asset URL: ' + url);
  }
  return file;
}

function fileAt(dist, file) {
  const resolved = realpathSync(path.join(dist, relativeUrl(file)));
  const relative = path.relative(dist, resolved);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw new Error('Web asset escapes the output directory: ' + file);
  }
  return readFileSync(resolved);
}

function attr(tag, name) {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

// Follow the manifest's static imports, including shared chunks and explicit
// HTML module preloads. Dynamic imports are deliberately excluded.
export function measureWebEntry(directory, manifestPath) {
  const dist = realpathSync(directory);
  const html = fileAt(dist, 'index.html').toString('utf8');
  const manifest = JSON.parse(manifestPath
    ? readFileSync(manifestPath, 'utf8') : fileAt(dist, '.vite/manifest.json').toString('utf8'));
  const byFile = new Map(Object.entries(manifest).map(([key, entry]) => [entry.file, key]));
  const files = new Set();
  const visited = new Set();

  function include(key) {
    if (visited.has(key)) return;
    const entry = Object.hasOwn(manifest, key) && manifest[key];
    if (!entry || typeof entry.file !== 'string' || !script.test(entry.file)) {
      throw new Error('Missing JS entry in Vite manifest: ' + key);
    }
    visited.add(key);
    files.add(relativeUrl(entry.file));
    for (const dependency of entry.imports ?? []) include(dependency);
  }

  const inline = [];
  let modules = 0;
  for (const match of html.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script\s*>/gi)) {
    const [, tag, body] = match;
    const type = attr(tag, 'type')?.toLowerCase();
    if (type && type !== 'module' && !/javascript|ecmascript/.test(type)) continue;
    const src = attr(tag, 'src');
    if (!src) {
      if (body.trim()) inline.push(Buffer.from(body));
      continue;
    }
    const file = relativeUrl(src);
    if (!script.test(file)) throw new Error('Unexpected JavaScript URL: ' + src);
    const key = byFile.get(file);
    if (type === 'module') {
      if (!key) throw new Error('HTML module missing from Vite manifest: ' + file);
      modules++;
    }
    if (key) include(key);
    else files.add(file);
  }
  if (!modules) throw new Error('No built JavaScript module entry found');
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = attr(tag, 'rel')?.toLowerCase();
    if (rel !== 'modulepreload' && !(rel === 'preload' && attr(tag, 'as') === 'script')) continue;
    const href = attr(tag, 'href');
    if (!href) throw new Error('Preloaded script missing an href');
    const file = relativeUrl(href), key = byFile.get(file);
    if (key) include(key);
    else if (rel === 'modulepreload') throw new Error('Preloaded module missing from Vite manifest: ' + file);
    else files.add(file);
  }
  const chunks = Array.from(files, file => ({ file, gzipBytes: gzipBytes(fileAt(dist, file)) }));
  inline.forEach((bytes, i) => chunks.push({ file: `index.html#inline-${i + 1}`, gzipBytes: gzipBytes(bytes) }));
  const total = chunks.reduce((sum, entry) => sum + entry.gzipBytes, 0);
  return { totalGzipBytes: total, limitBytes, targetBytes, passed: total < limitBytes, targetMet: total <= targetBytes, chunks };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [, , dist = 'apps/web/dist', manifestPath] = process.argv;
  try {
    const measurement = measureWebEntry(dist, manifestPath);
    console.log(JSON.stringify(measurement, null, 2));
    if (!measurement.passed) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
