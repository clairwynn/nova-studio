import { ArchiveImportPreview,type ArchiveChoice } from './ArchiveImportPreview.js';
import type { ZipImportPreview } from './archiveImportTypes.js';
import type {RemovalState} from './useDatasetDeletion.js';
import {humanSize} from './albumTypes.js';
import React, { useRef, useState } from 'react';
import { FolderOpen, Image as ImageIcon, Upload } from 'lucide-react';
import type { DatasetRecord, PluginClientHost } from '@stelaxis/plugin-sdk';
import { useDraftGuard, Button, InfoTooltip, Input, Modal, SegmentedControl, Textarea } from '@stelaxis/ui';

export type DatasetWithImages = DatasetRecord & { imageCount: number; broken?: boolean };

const MAX_ARCHIVE_UPLOAD_BYTES = 512 * 1024 * 1024;

interface DatasetImportModalProps {
  open: boolean;
  onClose: () => void;
  host: PluginClientHost;
  pluginId: string;
  busy: boolean;
  setBusy: (next: boolean) => void;
  onImported: (name: string | null) => Promise<void>;
}

export const DatasetImportModal: React.FC<DatasetImportModalProps> = ({
  open,
  onClose,
  host,
  pluginId,
  busy,
  setBusy,
  onImported,
}) => {
  const [importTab, setImportTab] = useState('folder');
  const [sourcePath, setSourcePath] = useState('');
  const [datasetName, setDatasetName] = useState('');
  const [folderMode, setFolderMode] = useState<'link' | 'copy'>('link');
  const zipRef = useRef<HTMLInputElement>(null);

  const pending = useRef(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [archiveFile, setArchiveFile] = useState<File | null>(null);
  const [preview,setPreview]=useState<ZipImportPreview>();
  const [archiveLoading,setArchiveLoading]=useState(false);
  const archiveRequest=useRef<AbortController|undefined>(undefined);
  React.useEffect(()=>()=>archiveRequest.current?.abort(),[]);

  const discardPreview=async()=>{
    if(!preview)return;
    setPreview(undefined);
    await host.fetchJson('/api/plugins/'+pluginId+'/datasets/import-preview/'+preview.id+'/discard',
      {method:'POST',body:'{}'}).catch(()=>{});
  };

  const guard = useDraftGuard(open, [datasetName, sourcePath, Boolean(archiveFile)], () => {
    if (pending.current) return;
    void discardPreview();
    setSourcePath(''); setDatasetName(''); setArchiveFile(null); setFormError(null); onClose();
  }, busy);

  const finishImport = async (name: string | null) => {
    setPreview(undefined);
    onClose(); setSourcePath(''); setDatasetName(''); setArchiveFile(null);
    try { await onImported(name); } catch { host.toast('warning', '已导入，列表刷新失败'); }
  };

  const handleImportFolder = async () => {
    if (pending.current || busy || !sourcePath.trim()) return;
    pending.current = true; setBusy(true); setFormError(null);
    try {
      const res = await host.fetchJson<{ name: string }>(`/api/plugins/${pluginId}/import-folder`, {
        method: 'POST', body: JSON.stringify({ sourcePath, datasetName, mode: folderMode }),
      });
      host.toast('success', '导入成功', res.name);
      await finishImport(res.name);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '暂时无法导入这个文件夹，请重试。');
    } finally {
      pending.current = false; setBusy(false);
    }
  };

  const handleArchiveUpload = async (file: File) => {
    if (pending.current || busy) return;
    if (file.size > MAX_ARCHIVE_UPLOAD_BYTES) {
      setArchiveFile(null); setFormError('压缩包超过 512 MB，请改用本机文件夹。');
      return;
    }
    setArchiveFile(file);
    const isPreview=/\.zip$/i.test(file.name);
    const request=new AbortController();
    archiveRequest.current=request;
    setArchiveLoading(true);
    pending.current = true; setBusy(true); setFormError(null);
    try {
      await discardPreview();
      const q = new URLSearchParams({ filename: file.name, datasetName: datasetName.trim() });
      const init={method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file,signal:request.signal};
      if(isPreview){
        const next=await host.fetchJson<ZipImportPreview>('/api/plugins/'+pluginId+'/datasets/import-preview?'+q.toString(),init);
        setPreview(next);
        return;
      }
      const res = await host.fetchJson<{ name: string; extractedFiles: number }>(
        `/api/plugins/${pluginId}/import-zip?${q.toString()}`,
        init,
      );
      host.toast('success', '导入成功', `${res.name} · ${res.extractedFiles} 文件`);
      await finishImport(res.name);
    } catch (err) {
      if(request.signal.aborted)setFormError(isPreview?'已取消预览':'已请求取消，返回相册可核对导入结果');
      else setFormError(err instanceof Error ? err.message : '暂时无法导入这个压缩包，请重试。');
    } finally {
      archiveRequest.current=undefined;setArchiveLoading(false);
      pending.current = false; setBusy(false);
    }
  };

  const commit=async(choice:ArchiveChoice)=>{
    if(!preview||pending.current||busy)return;
    pending.current=true;setBusy(true);setFormError(null);
    try{
      const result=await host.fetchJson<{names:string[]}>('/api/plugins/'+pluginId+'/datasets/import-preview/'+preview.id+'/commit',
        {method:'POST',body:JSON.stringify(choice)});
      host.toast('success','已导入 '+result.names.length+' 个相册',result.names.join('、'));
      await finishImport(result.names.length===1?result.names[0]!:null);
    }catch(error){
      const message=error instanceof Error?error.message:'导入失败';
      if(message.includes('已过期'))setPreview(undefined);
      setFormError(message);
    }
    finally{pending.current=false;setBusy(false);}
  };

  return (
    <Modal open={open} title="导入数据集" onClose={guard.requestClose} closeDisabled={busy}>
      {guard.prompt}
      <div className="space-y-4">
        <SegmentedControl
          value={importTab}
          onChange={(tab) => { if (!pending.current) { setImportTab(tab); setFormError(null); if(tab==='folder'){void discardPreview();setArchiveFile(null);} } }}
          className="[&_button]:whitespace-nowrap"
          options={[
            { value: 'folder', label: '本机文件夹' },
            { value: 'zip', label: '上传压缩包' },
          ]}
        />
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5"><label htmlFor="dataset-import-name" className="text-xs font-medium">名称</label><InfoTooltip content="留空时，自动使用文件夹或压缩包名称。" /></div>
          <Input id="dataset-import-name" value={datasetName} disabled={busy||!!preview} onChange={(e) => setDatasetName(e.target.value)} placeholder="anima_style_v1" />
        </div>
        {importTab === 'folder' ? (
          <>
            <div className="space-y-1.5">
              <label htmlFor="dataset-source-directory" className="text-xs font-medium">素材路径</label>
              <div className="flex items-start gap-2">
                <Textarea id="dataset-source-directory" rows={2}
                  data-testid="dataset-import-source-path" value={sourcePath} disabled={busy}
                  onChange={(e) => setSourcePath(e.target.value.replace(/[\r\n]/g, ''))}
                  placeholder="粘贴路径或点击浏览"
                  className="min-w-0 flex-1 resize-y font-mono [overflow-wrap:anywhere]"
                />
                <Button
                  variant="secondary"
                  onClick={async () => {
                    const p = await host.pickDirectory('选择数据集文件夹');
                    if (p) setSourcePath(p);
                  }}
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  浏览
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                方式
              </span>
              <SegmentedControl
                value={folderMode}
                onChange={(v) => setFolderMode(v as 'link' | 'copy')}
                className="[&_button]:whitespace-nowrap"
                options={[
                  { value: 'link', label: '链接原文件夹' },
                  { value: 'copy', label: '完整复制' },
                ]}
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" disabled={busy} onClick={guard.requestClose}>
                取消
              </Button>
              <Button type="button" data-testid="dataset-import-folder-submit" variant="primary" disabled={busy || !sourcePath.trim()} onClick={() => void handleImportFolder()}>
                {busy ? '导入中…' : formError ? '重试导入' : '确认导入'}
              </Button>
            </div>
          </>
        ) : (
          <div
            style={{ borderColor: 'var(--stelaxis-border-strong)', background: 'var(--stelaxis-surface)' }}
            className="rounded-xl border border-dashed p-6 text-center space-y-2"
          >
            <input ref={zipRef} type="file" accept=".zip,.tar,.tgz,.tar.gz" className="hidden" onChange={(e) => { const file = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (file) void handleArchiveUpload(file); }} />
            <ImageIcon className="w-6 h-6 mx-auto opacity-50" />
            <div className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
              .zip / .tar / .tar.gz / .tgz
            </div>
            <Button variant="primary" disabled={busy} onClick={() => zipRef.current?.click()}>
              <Upload className="w-3.5 h-3.5" />
              {busy ? '处理中…' : archiveFile?'更换压缩包':'选择压缩包'}
            </Button>
            {archiveLoading&&<Button type="button" variant="secondary" onClick={()=>archiveRequest.current?.abort()}>
              {archiveFile&&/\.zip$/i.test(archiveFile.name)?'取消预览':'取消导入'}
            </Button>}
            {formError && archiveFile && !preview && <Button type="button" variant="secondary" disabled={busy} onClick={() => void handleArchiveUpload(archiveFile)}>重试导入</Button>}
          </div>
        )}
        {importTab==='zip'&&preview&&<ArchiveImportPreview key={preview.id} preview={preview} busy={busy}
          commit={choice=>void commit(choice)}/>}
        {formError && <p role="alert" data-testid="dataset-import-error" className="rounded-lg px-3 py-2 text-sm [overflow-wrap:anywhere]" style={{ color: 'var(--stelaxis-red)', background: 'var(--stelaxis-red-soft)' }}>{formError}</p>}
      </div>
    </Modal>
  );
};

interface DatasetDeleteModalProps {
  target: DatasetWithImages | null;
  referenceState?:RemovalState;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

export const DatasetDeleteModal: React.FC<DatasetDeleteModalProps> = ({ target, referenceState, busy, onClose, onConfirm }) => (
  <Modal dangerous open={target !== null} title="移除数据集？" onClose={onClose} closeDisabled={busy}>
    {target ? (
      <div className="space-y-4">
        <p className="text-xs leading-relaxed" style={{ color: 'var(--stelaxis-text-secondary)' }}>
          {target.importMode === 'junction'
            ? `仅解除「${target.name}」的联接，源文件夹和文件全部保留。`
            : `将永久删除「${target.name}」整个文件夹，包括原图备份、已移除的文件、隐藏文件和所有子目录。此操作不可撤销。`}
        </p>
        {referenceState?.removal?.action==='deleted'&&<div className="space-y-1 text-sm">
          <p>共 {referenceState.removal.files} 个文件，{referenceState.removal.folders} 个子目录，占用 {humanSize(referenceState.removal.bytes)}。</p>
          <p>其中 {referenceState.removal.internalFiles} 个文件位于备份、回收或隐藏路径中。</p>
          {referenceState.removal.links>0&&<p>另有 {referenceState.removal.links} 个联接或符号链接，仅移除链接本身。</p>}
        </div>}
        {!referenceState&&<p role="status">正在核对移除范围和训练引用</p>}
        {referenceState?.error&&<p role="alert">{referenceState.error}</p>}
        {!!referenceState?.references.length&&<p role="status">训练引用 · {referenceState.references.join('、')}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" data-stelaxis-cancel variant="secondary" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="button" data-stelaxis-confirm variant="danger" disabled={busy||!referenceState?.removal||!!referenceState.error||!!referenceState.references.length} onClick={() => void onConfirm()}>
            {target.importMode === 'junction' ? '解除联接' : '确认删除'}
          </Button>
        </div>
      </div>
    ) : null}
  </Modal>
);
