import fs from 'node:fs';

const rootMetadata = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  name?: unknown;
  version?: unknown;
};
if ((rootMetadata.name !== 'nova-studio' && rootMetadata.name !== 'nova-studio-runtime') || typeof rootMetadata.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(rootMetadata.version)) {
  throw new Error('Nova Studio 产品版本无效');
}
export const serverVersion = rootMetadata.version;
