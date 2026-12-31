import React, { useEffect, useId, useRef, useState } from 'react';
import { Button, Input, Modal, PathPickerInput, useDraftGuard } from '@stelaxis/ui';
import { errorText, type AlbumPort } from './albumTypes.js';

export type AddedFolder = { id: string; folder: string; count: number };
type Props = {
  port: AlbumPort;
  identity: string;
  blocked: string;
  close: () => void;
  added: (receipt: AddedFolder) => void;
};

export function AlbumFolderModal({ port, identity, blocked, close, added }: Props) {
  const [sourcePath, setSourcePath] = useState('');
  const [folder, setFolder] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const request = useRef<AbortController | null>(null);
  const sourceId = useId();
  const guard = useDraftGuard(true, [sourcePath, folder], close, busy || picking);
  useEffect(() => () => request.current?.abort(), []);

  const pick = async () => {
    if (picking || request.current) return null;
    setPicking(true);
    try { return await port.host.pickDirectory('选择要添加的素材文件夹'); }
    catch { setError('无法打开文件夹选择器，请粘贴本机路径。'); return null; }
    finally { setPicking(false); }
  };
  const submit = async () => {
    if (!sourcePath.trim() || blocked || picking || request.current) return;
    const ctrl = new AbortController();
    request.current = ctrl;
    setBusy(true);
    setError('');
    try {
      const receipt = await port.host.fetchJson<AddedFolder>(port.api + '/add-folder', {
        method: 'POST', signal: ctrl.signal, body: JSON.stringify({ sourcePath, folder, identity }),
      });
      if (receipt.id !== port.datasetId || !receipt.folder || !Number.isSafeInteger(receipt.count) || receipt.count < 1)
        throw new Error('未能确认添加结果，请刷新相册核对。');
      added(receipt);
    } catch (e) {
      setError(ctrl.signal.aborted ? '已请求取消，请刷新相册核对结果。' : errorText(e));
    } finally {
      request.current = null;
      setBusy(false);
    }
  };

  return <Modal open title="导入素材" onClose={guard.requestClose} closeDisabled={busy || picking}>
    {guard.prompt}
    <div className="space-y-4 text-sm">
      <p className="break-words">将图片、视频和配套标注复制到「{port.datasetId}」的新子文件夹中，保留原件。</p>
      <div className="space-y-1.5">
        <label htmlFor={sourceId}>本机素材文件夹</label>
        <PathPickerInput inputProps={{ id: sourceId, autoFocus: true, disabled: busy || picking }}
          value={sourcePath} placeholder="粘贴路径或点击浏览" onPick={busy || picking ? undefined : pick}
          onChange={value => { setSourcePath(value); setError(''); }}/>
      </div>
      <label className="block space-y-1.5">
        <span>相册内的子文件夹名</span>
        <Input value={folder} maxLength={80} placeholder="留空沿用原文件夹名" disabled={busy || picking}
          onChange={e => { setFolder(e.target.value); setError(''); }}/>
      </label>
      <p className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
        每次最多 2 GiB。遇到同名文件夹会停止，不会覆盖已有素材。
        单个标注最多 2 MiB，内置模型训练时最多 1 MiB。
      </p>
      {(blocked || error) && <p role="alert" className="break-words"
        style={{ color: 'var(--stelaxis-red)' }}>{blocked || error}</p>}
      <div className="flex justify-end gap-2">
        {busy ? <Button onClick={() => request.current?.abort()}>取消导入</Button>
          : <Button disabled={picking} onClick={guard.requestClose}>取消</Button>}
        <Button variant="primary" disabled={busy || picking || !!blocked || !sourcePath.trim()}
          onClick={() => void submit()}>{busy ? '正在复制…' : error ? '重试导入' : '确认导入'}</Button>
      </div>
    </div>
  </Modal>;
}
