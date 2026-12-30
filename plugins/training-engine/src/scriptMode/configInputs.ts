import { z } from 'zod';
import { configTree, filename } from '../config/fields.js';
import type { ScriptConfig } from '../config/schema.js';

const reserved = new Set(['_host_config.json', 'provenance.json', 'assets.json', 'train.exit', 'models', 'output', 'control', 'runtime']);
export const scriptInputFilename = filename.refine(name =>
  !reserved.has(name.toLowerCase()) && /\.(?:json|ya?ml|toml|cfg|ini|txt)$/i.test(name), '脚本配置文件名无效或被保留');
export const auxiliaryConfigFiles = z.array(z.object({
  filename: scriptInputFilename,
  content: z.string().max(262_144),
}).strict()).max(5).default([]);
export const artifactExtensions = z.array(z.string().regex(/^\.[a-z][a-z0-9]{0,11}$/)).max(12)
  .transform(values => [...new Set(values)]).default([]);
export const scriptModeExtras = {
  auxiliaryConfigFiles: auxiliaryConfigFiles.optional(),
  artifactExtensions: artifactExtensions.optional(),
};

export function scriptInputs(config: ScriptConfig) {
  const extras = config.scriptMode as ScriptConfig['scriptMode'] & {
    auxiliaryConfigFiles?: unknown;
    artifactExtensions?: unknown;
  };
  const files = auxiliaryConfigFiles.parse(configTree.parse(extras.auxiliaryConfigFiles ?? []));
  const main = config.scriptMode.configFile;
  const names = new Set<string>();
  const entries = [...(main ? [{filename:scriptInputFilename.parse(main.filename), content:main.content}] : []), ...files];
  for (const file of entries) {
    if (names.has(file.filename.toLowerCase())) throw new Error('脚本配置文件名重复');
    names.add(file.filename.toLowerCase());
  }
  return {files: entries, artifactExtensions: artifactExtensions.parse(extras.artifactExtensions)};
}
