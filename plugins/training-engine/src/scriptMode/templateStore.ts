import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { configTree, identifier } from '../config/fields.js';
import { parseRawConfig, writeRawConfig } from '../config/rawCodec.js';
import { BUILTIN_TEMPLATES, UserTemplateSchema, type ScriptTemplate } from './builtinTemplates.js';

const user = configTree.pipe(UserTemplateSchema);
const builtIn = (id: string) => BUILTIN_TEMPLATES.some((t) => t.id.toLowerCase() === id.toLowerCase());
export class TemplateStore {
  constructor(private readonly folder: string) {}
  private directory(): string {
    fs.mkdirSync(this.folder, { recursive: true });
    if (fs.lstatSync(this.folder).isSymbolicLink() || fs.realpathSync(this.folder) !== path.resolve(this.folder)) {
      throw new Error('模板目录无效');
    }
    return this.folder;
  }
  private target(id: string): string {
    if (builtIn(id) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(identifier.parse(id))
        || /^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])$/i.test(id)) throw new Error('模板标识无效或已保留');
    const target = path.join(this.directory(), id + '.json');
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw new Error('模板文件无效');
    return target;
  }
  list(): ScriptTemplate[] {
    const items = BUILTIN_TEMPLATES.map((t) => structuredClone(t));
    for (const name of fs.readdirSync(this.directory()).sort()) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      const file = this.target(id);
      if (fs.statSync(file).size > 1024 * 1024) throw new Error('模板超过大小限制');
      const record = user.parse(parseRawConfig(fs.readFileSync(file, 'utf8'), 'json'));
      if (record.id !== id) throw new Error('模板文件与标识不一致');
      items.push({ ...record, isBuiltin: false, isSimulation: false });
    }
    return items;
  }
  save(input: unknown): ScriptTemplate {
    const record = user.parse(input);
    const target = this.target(record.id);
    const temp = target + '.' + randomUUID() + '.tmp';
    const data = writeRawConfig(record, 'json');
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, target);
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    return { ...record, isBuiltin: false, isSimulation: false };
  }
  remove(id: string): boolean {
    const file = this.target(id);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }
}
