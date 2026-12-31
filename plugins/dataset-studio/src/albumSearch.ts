import type { PluginClientHandoff } from '@stelaxis/plugin-sdk';
import type { Album } from './albumTypes.js';
import { albumIdentityMessage, ambiguousAlbumId } from './albumIdentity.js';

type Row = Pick<Album, 'id' | 'broken' | 'unreadable'>;
type Decision = { open: string } | { warning: string };
export const finishEditing = '已保留当前操作，请先完成编辑或返回列表，再搜索其他相册。';

// The host retains the last handoff for the life of this route. Back, refresh
// and dataset.changed must never replay it. Resolve against a fresh list, not
// an arbitrary ID supplied by another plugin.
export class AlbumSearch {
  private seen = 0;
  private target?: string;

  receive(request: PluginClientHandoff | undefined, pluginId: string, current: string | null) {
    if (request?.kind !== 'spotlight.dataset') { this.cancel(); return; }
    if (!Number.isSafeInteger(request.id) || request.id < this.seen) { this.cancel(); return; }
    if (request.id === this.seen) return;
    this.seen = request.id;
    this.cancel();
    const { providerId, datasetId } = request.payload ?? {};
    if (providerId !== pluginId || typeof datasetId !== 'string' || !datasetId.trim() ||
        datasetId === current || /^[._]|[\\/\u0000-\u001f]/.test(datasetId)) return;
    this.target = datasetId;
  }

  get pending() { return this.target !== undefined; }
  cancel() { this.target = undefined; }

  resolve(rows: readonly Row[], blocked: boolean): Decision | undefined {
    const id = this.target;
    if (id === undefined) return;
    this.cancel();
    if (blocked) return { warning: finishEditing };
    if (ambiguousAlbumId(id)) return { warning: albumIdentityMessage };
    const found = rows.find(row => row.id === id);
    if (!found || found.broken || found.unreadable) {
      return { warning: '目标相册已移除或无法读取，请刷新数据集并检查源文件夹。' };
    }
    return { open: found.id };
  }
}
