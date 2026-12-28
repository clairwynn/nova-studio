#!/usr/bin/env node
import { realpath, mkdir, open, readFile, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { PluginCategorySchema, PluginGroupSchema, PluginManifestSchema } from '../packages/plugin-sdk/src/manifest.ts';

const groupsByCategory = {
  'compute-provider': 'compute',
  'training-engine': 'training',
  workload: 'comfyui',
  dataset: 'training',
  storage: 'storage',
  automation: 'automation',
  utility: 'system',
};

const hostPeers = {
  '@stelaxis/plugin-sdk': '^3.0.0',
  '@stelaxis/ui': '^3.0.0',
  react: '^19.1.0',
  'react-dom': '^19.1.0',
  'lucide-react': '^0.511.0',
};

const templateFiles = [
  '.gitignore', 'README.md', 'pnpm-workspace.yaml', 'src/server.ts', 'src/client.tsx',
  'esbuild.config.mjs', 'toolchain.mjs', 'vitest.config.mjs', 'test-template.mjs', 'tests/plugin.test.ts',
];

const usage = `用法：pnpm create-plugin --id ext.my-tool --category utility [--out <父目录>]
也可使用 pnpm plugin:create，省略参数进入交互。
可选：--name <显示名> --group <分组> --yes --help
默认在当前目录的 external-plugins 下创建 <id> 子目录，不覆盖现有文件或目录。`;

function validateId(id) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 64) {
    throw new Error('外部插件 ID 必须为 <发布者>.<名称>，使用小写字母、数字和连字符。');
  }
  const vendor = id.split('.')[0];
  if (vendor === 'stelaxis' || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(vendor)) {
    throw new Error('不可使用此保留的外部插件 ID。');
  }
}

async function readAnswers(args) {
  const { values } = parseArgs({
    args: args[0] === '--' ? args.slice(1) : args,
    options: {
      id: { type: 'string' }, category: { type: 'string' }, group: { type: 'string' },
      name: { type: 'string' }, out: { type: 'string' }, yes: { type: 'boolean' }, help: { type: 'boolean' },
    },
    allowPositionals: false,
  });
  if (values.help) return null;
  if (values.id !== undefined || values.yes || !process.stdin.isTTY) return values;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return {
      ...values,
      id: (await prompt.question('外部插件 ID：')).trim(),
      category: values.category ?? ((await prompt.question('插件类别（默认 utility）：')).trim() || 'utility'),
      name: values.name ?? (await prompt.question('显示名（默认使用 ID）：')).trim(),
      out: values.out ?? (await prompt.question('输出父目录（默认 external-plugins）：')).trim(),
    };
  } finally {
    prompt.close();
  }
}

async function createProject(answers) {
  const id = answers.id ?? '';
  validateId(id);
  const category = PluginCategorySchema.parse(answers.category ?? 'utility');
  const group = PluginGroupSchema.parse(answers.group ?? groupsByCategory[category]);
  const name = answers.name || id;
  const version = '0.1.0';
  const manifest = PluginManifestSchema.parse({
    id, name, version, apiVersion: '3', category,
    description: '查看插件服务状态。',
    entry: { server: './dist/server.mjs', client: './dist/client.mjs' },
    contributes: {
      group,
      navItems: [{ id: 'home', label: name, path: '/p/' + id, icon: 'Puzzle', section: 'system' }],
    },
    permissions: [],
  });
  const packageJson = {
    name: id, version, private: true, type: 'module',
    engines: { node: '>=24.0.0' },
    scripts: { build: 'node esbuild.config.mjs', test: 'node test-template.mjs' },
    peerDependencies: hostPeers,
    devDependencies: { esbuild: '^0.25.2', vitest: '^3.1.2' },
  };
  const sources = await Promise.all(templateFiles.map(async (name) => [
    name,
    await readFile(new URL('./plugin-template/' + name + '.template', import.meta.url), 'utf8'),
  ]));
  const json = (value) => JSON.stringify(value, null, 2) + '\n';
  sources.push(['stelaxis.plugin.json', json(manifest)], ['package.json', json(packageJson)]);
  const out = path.resolve(answers.out || 'external-plugins');
  await mkdir(out, { recursive: true });
  const project = path.join(await realpath(out), id);
  try {
    await mkdir(project);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('目标已存在：' + project);
    throw error;
  }
  const directories = [project];
  const createdFiles = [];
  try {
    for (const directory of ['src', 'tests']) {
      const target = path.join(project, directory);
      await mkdir(target);
      directories.push(target);
    }
    for (const [filename, source] of sources) {
      const target = path.join(project, filename);
      const handle = await open(target, 'wx');
      createdFiles.push(target);
      try {
        await handle.writeFile(source, 'utf8');
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    for (const filename of createdFiles.reverse()) await unlink(filename).catch(() => {});
    for (const directory of directories.reverse()) await rmdir(directory).catch(() => {});
    throw error;
  }
  console.log(project);
}

try {
  const answers = await readAnswers(process.argv.slice(2));
  if (answers) await createProject(answers);
  else console.log(usage);
} catch (error) {
  console.error('无法创建插件：' + error.message);
  process.exitCode = 1;
}
