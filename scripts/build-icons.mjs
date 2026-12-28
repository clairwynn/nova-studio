import { Resvg } from '@resvg/resvg-js';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const assets = resolve(root, 'docs/stelaxis-3x/assets');
const target = resolve(root, 'apps/desktop/src-tauri/icons');
const web = resolve(root, 'apps/web/public');
const svg = name => readFileSync(resolve(assets, 'stelaxis_icon_' + name + '.svg'), 'utf8').replaceAll('\r\n', '\n');
const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const master = svg('master');
const small = svg('small');
const tray = svg('tray');
const raster = (source, width) => {
  const icon = new Resvg(source, { fitTo: { mode: 'width', value: width }, font: { loadSystemFonts: false } }).render();
  if (icon.width !== width || icon.height !== width) throw new Error('图标宽高不匹配');
  const png = icon.asPng();
  if (png[25] !== 6 || icon.pixels[3] !== 0) throw new Error('图标需要透明背景和 RGBA 通道');
  return png;
};

function ico(entries) {
  const index = Buffer.alloc(6 + 16 * entries.length);
  index.writeUInt16LE(1, 2);
  index.writeUInt16LE(entries.length, 4);
  let offset = index.length;
  entries.forEach(([size, bytes], i) => {
    const pos = 6 + i * 16;
    index[pos] = index[pos + 1] = size === 256 ? 0 : size;
    index.writeUInt16LE(1, pos + 4);
    index.writeUInt16LE(32, pos + 6);
    index.writeUInt32LE(bytes.length, pos + 8);
    index.writeUInt32LE(offset, pos + 12);
    offset += bytes.length;
  });
  return Buffer.concat([index, ...entries.map(([, bytes]) => bytes)]);
}

function icns(images) {
  const chunk = (kind, bytes) => {
    const header = Buffer.alloc(8);
    header.write(kind, 0, 'ascii');
    header.writeUInt32BE(bytes.length + 8, 4);
    return Buffer.concat([header, bytes]);
  };
  const kinds = { icp4: 16, icp5: 32, icp6: 64, ic07: 128, ic08: 256, ic09: 512, ic10: 1024 };
  return chunk('icns', Buffer.concat(Object.entries(kinds).map(([kind, size]) => chunk(kind, images.get(size)))));
}

const images = new Map(sizes.map(size => [size, raster(size <= 32 ? small : master, size)]));
const outputs = new Map([
  ['icon.ico', ico([...images].filter(([size]) => size <= 256))],
  ['icon.icns', icns(images)],
  ['icon.png', images.get(256)],
  ['tray-light.png', raster(tray, 32)],
  ['tray-dark.png', raster(tray.replaceAll('#18181B', '#FFFFFF'), 32)],
  ...[...images].map(([size, bytes]) => [size + 'x' + size + '.png', bytes]),
]);

mkdirSync(target, { recursive: true });
mkdirSync(web, { recursive: true });
const save = (file, data) => {
  try { if (readFileSync(file).equals(Buffer.from(data))) return; }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  writeFileSync(file, data);
};
for (const [name, content] of outputs) save(resolve(target, name), content);
save(resolve(web, 'stelaxis.svg'), small);
console.log('Stelaxis icons:', outputs.size, 'desktop assets + favicon');