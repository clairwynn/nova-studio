// Album IDs come from directory names. Trimming an existing ID can select a
// different sibling. Windows also accepts a trailing dot as an alias.
export const ambiguousAlbumId = (id: string) => id !== id.trim() || id.endsWith('.');
export const albumIdentityMessage = '相册名称首尾含空白或以点结尾，请在文件管理器中重命名后刷新数据集。';
export class AlbumIdentityError extends Error {
  constructor() { super(albumIdentityMessage); }
}
