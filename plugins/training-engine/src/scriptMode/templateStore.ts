import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { configTree, identifier } from '../config/fields.js';
import { parseRawConfig, writeRawConfig } from '../config/rawCodec.js';
import { PackError } from '../packs/packSecurity.js';
import { BUILTIN_TEMPLATES, UserTemplateSchema, type ScriptTemplate } from './builtinTemplates.js';

const user = configTree.pipe(UserTemplateSchema);
const builtIn = (id: string) => BUILTIN_TEMPLATES.some((t) => t.id.toLowerCase() === id.toLowerCase());
const isEnoent = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';

export interface DamagedScriptTemplate {
  id: string;
  file: string;
  reason: 'invalid_name_or_file' | 'too_large' | 'invalid_content' | 'id_mismatch';
  removable: boolean;
}

export class TemplateStore {
  constructor(private readonly folder: string) {}

  private async directory(): Promise<string> {
    await fs.promises.mkdir(this.folder, { recursive: true });
    const [st, real] = await Promise.all([fs.promises.lstat(this.folder), fs.promises.realpath(this.folder)]);
    if (st.isSymbolicLink() || real !== path.resolve(this.folder)) {
      throw new Error('模板目录无效');
    }
    return this.folder;
  }

  private async target(id: string): Promise<string> {
    if (builtIn(id) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(identifier.parse(id))
        || /^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])$/i.test(id)) throw new PackError('TEMPLATE_INVALID', '模板标识无效或已保留');
    const target = path.join(await this.directory(), id + '.json');
    const stat = await fs.promises.lstat(target).catch((err: unknown) => {
      if (isEnoent(err)) return null;
      throw err;
    });
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw new PackError('TEMPLATE_INVALID', '模板文件无效');
    return target;
  }

  async list(): Promise<ScriptTemplate[]> { return (await this.inventory()).templates; }

  async inventory(): Promise<{ templates: ScriptTemplate[]; damagedTemplates: DamagedScriptTemplate[] }> {
    const templates = BUILTIN_TEMPLATES.map(item => structuredClone(item));
    const damagedTemplates: DamagedScriptTemplate[] = [];
    const entries = (await fs.promises.readdir(await this.directory())).sort();
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      let reason: DamagedScriptTemplate['reason'] = 'invalid_name_or_file';
      let removable = false;
      try {
        const file = await this.target(id);
        removable = true;
        reason = 'too_large';
        if ((await fs.promises.stat(file)).size > 1024 * 1024) throw new Error('文件超限');
        reason = 'invalid_content';
        const record = user.parse(parseRawConfig(await fs.promises.readFile(file, 'utf8'), 'json'));
        reason = 'id_mismatch';
        if (record.id !== id) throw new Error('标识不一致');
        templates.push({ ...record, isBuiltin: false, isSimulation: false });
      } catch {
        damagedTemplates.push({ id, file: name, reason, removable });
      }
    }
    return { templates, damagedTemplates };
  }

  async save(input: unknown): Promise<ScriptTemplate> {
    const record = user.parse(input);
    const target = await this.target(record.id);
    const temp = target + '.' + randomUUID() + '.tmp';
    const data = writeRawConfig(record, 'json');
    const fh = await fs.promises.open(temp, 'wx', 0o600);
    try {
      try { await fh.writeFile(data, 'utf8'); await fh.sync(); } finally { await fh.close(); }
      await fs.promises.rename(temp, target);
    } finally {
      await fs.promises.unlink(temp).catch((err: unknown) => { if (!isEnoent(err)) throw err; });
    }
    return { ...record, isBuiltin: false, isSimulation: false };
  }

  async remove(id: string): Promise<boolean> {
    const file = await this.target(id);
    try {
      await fs.promises.unlink(file);
      return true;
    } catch (err) {
      if (isEnoent(err)) return false;
      throw err;
    }
  }
}
