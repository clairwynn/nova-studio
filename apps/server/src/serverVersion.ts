import fs from 'node:fs';

const rootMetadata = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  name?: unknown;
  version?: unknown;
};
if ((rootMetadata.name !== 'stelaxis' && rootMetadata.name !== 'stelaxis-runtime') || typeof rootMetadata.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(rootMetadata.version)) {
  throw new Error('Stelaxis 产品版本无效');
}
export const serverVersion = rootMetadata.version;
