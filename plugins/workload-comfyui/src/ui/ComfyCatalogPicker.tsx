import React, { useEffect, useRef, useState } from 'react';
import { Badge, Button, Input, Select } from '@stelaxis/ui';
import { catalogAsset, catalogKinds, catalogSources, createCatalogClient, isShardIndex,
  type CatalogFiles, type CatalogHeader, type CatalogHost, type CatalogKind, type CatalogModel, type CatalogSource,
} from '../catalogContract.js';
import type { CloudModelOption } from './comfyTypes.js';

function bytesText(bytes: number | undefined) {
  return bytes === undefined ? '体积待核实' : bytes >= 1e9 ? (bytes / 1e9).toFixed(2) + ' GB'
    : (bytes / 1e6).toFixed(1) + ' MB';
}

export function ComfyCatalogPicker({host, add, shardPreflight}: {
  host: CatalogHost; add: (option: CloudModelOption) => string | undefined; shardPreflight?: boolean;
}) {
  const [source, setSource] = useState<CatalogSource>('hf');
  const [kind, setKind] = useState<CatalogKind>('base');
  const [auth, setAuth] = useState(false);
  const [q, setQuery] = useState('');
  const [results, setResults] = useState<CatalogModel[]>([]);
  const [searched, setSearched] = useState(false);
  const [model, setModel] = useState<CatalogModel>();
  const [tree, setTree] = useState<CatalogFiles>();
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState('');
  const [header, setHeader] = useState<CatalogHeader>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const client = createCatalogClient(host);
  const cancel = () => {
    request.current?.abort();
    setBusy(false);
    setNotice('');
  };
  const clearFiles = () => {
    setTree(undefined); setSelected(''); setHeader(undefined); setFilter('');
  };
  const clearSearch = () => {
    cancel(); clearFiles(); setSearched(false); setModel(undefined); setResults([]);
  };
  const perform = async (operation: (signal: AbortSignal) => Promise<void>, failure: string) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true); setNotice('');
    try { await operation(controller.signal); }
    catch { if (!controller.signal.aborted) setNotice(failure); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  };
  const search = () => {
    clearSearch();
    void perform(async signal => {
      const matches = await client.search(source, q.trim(), kind, auth, signal);
      if (!signal.aborted) { setResults(matches); setSearched(true); }
    }, '无法搜索该目录，请检查源站或授权设置后重试。');
  };
  const browse = (item: CatalogModel, revision?: string) => {
    clearFiles(); setModel(item);
    void perform(async signal => {
      const next = await client.files(item, revision, auth, signal);
      if (!signal.aborted) setTree(next);
    }, '无法读取文件目录，请检查公开访问或源站授权。');
  };
  const rows = (tree?.files ?? []).filter(file => /\.(?:safetensors|gguf|safetensors\.index\.json)$/i.test(file.path));
  const visible = rows.map((file, index) => ({file, index}))
    .filter(({file, index}) => String(index) === selected || file.path.toLowerCase().includes(filter.trim().toLowerCase()));
  const file = selected === '' ? undefined : rows[Number(selected)];
  const inspect = (key: string) => {
    cancel(); setSelected(key); setHeader(undefined);
    const entry = key === '' ? undefined : rows[Number(key)];
    if (!tree || !entry) return;
    if ((entry.requiresAuth || tree.requiresAuth) && !auth) {
      setNotice('这个文件需要授权。勾选使用源站凭据后重新搜索。');
      return;
    }
    void perform(async signal => {
      const report = await client.inspect(tree, entry, auth, signal);
      if (!signal.aborted) setHeader(report);
    }, '文件检查未通过，可能缺少分片、授权无效或文件已变更。');
  };
  const inspectShards = () => {
    if (!tree || header?.architecture !== 'sharded') return;
    void perform(async signal => {
      const report = await client.shardPrecision(tree, header, auth, signal);
      if (!signal.aborted) setHeader(report);
    }, '部分分片读取失败，请检查源站状态和文件授权。');
  };
  const choose = () => {
    if (!tree || !file || !header) return;
    try {
      const asset = catalogAsset(tree, file, kind, auth);
      if (isShardIndex(file.path)) {
        const sizes = [file.bytes, ...(header.shards ?? []).map(name => tree.files.find(row => row.path === name)?.bytes)];
        asset.approxBytes = sizes.every(n => n !== undefined) ? sizes.reduce<number>((sum, n) => sum + (n ?? 0), 0) : undefined;
      }
      const id = 'catalog:' + JSON.stringify([asset.sourceType, asset.repoOrUrl, asset.revision, asset.filename, kind]);
      const hint = [header.precision, bytesText(asset.approxBytes), catalogSources[tree.source]].filter(Boolean).join(' · ');
      setNotice(add({id, asset, label: file.path, hint}) ?? '已加入启动资产');
    } catch (error) { setNotice(error instanceof Error ? error.message : '无法选择该文件'); }
  };
  const shardBlocked = file && isShardIndex(file.path) && (!shardPreflight || source === 'civitai' || !header?.shards?.length);
  const dtypeTotal = header?.precisionBreakdown?.reduce((total, row) => total + row.bytes, 0) ?? 0;

  return <details className="rounded-xl border border-[var(--stelaxis-border)] p-3 space-y-3">
    <summary className="cursor-pointer text-xs font-medium">搜索在线模型</summary>
    <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); if (q.trim() && !busy) search(); }}>
      <Select aria-label="模型源站" value={source} onChange={e => { clearSearch(); setAuth(false); setSource(e.target.value as CatalogSource); }}>
        {Object.entries(catalogSources).map(([key, name]) => <option value={key} key={key}>{name}</option>)}
      </Select>
      <Select aria-label="模型角色" value={kind} onChange={e => { clearSearch(); setKind(e.target.value as CatalogKind); }}>
        {Object.entries(catalogKinds).map(([key, name]) => <option value={key} key={key}>{name}</option>)}
      </Select>
      <Input aria-label="搜索模型" value={q} maxLength={160} onChange={e => setQuery(e.target.value)} className="min-w-32 flex-1" />
      <Button type="submit" size="sm" disabled={!q.trim() || busy}>搜索</Button>
    </form>
    <label className="flex items-center gap-2 text-xs">
      <input type="checkbox" checked={auth} onChange={e => { clearSearch(); setAuth(e.target.checked); }} />
      使用 {catalogSources[source]} 官方源的已配置凭据
    </label>
    {results.length > 0 && <Select aria-label="模型仓库" value={model?.repo ?? ''} disabled={busy} onChange={e => {
      const entry = results.find(row => row.repo === e.target.value);
      if (entry) browse(entry, entry.source === 'modelscope' ? undefined : entry.revision);
    }}>
      <option value="">选择模型仓库</option>
      {results.map(row => <option key={row.repo} value={row.repo}>{row.name}{row.requiresAuth ? ' · 受限' : ''}</option>)}
    </Select>}
    {searched && results.length === 0 && <p className="text-xs">未找到匹配模型</p>}
    {model && tree && <>
      <Select aria-label="模型分支或版本" value={tree.revision} disabled={busy} onChange={e => browse(model, e.target.value)}>
        {!tree.branches.some(entry => entry.name === tree.revision) && <option value={tree.revision}>{tree.revision}</option>}
        {tree.branches.map(entry => <option key={entry.name} value={entry.name}>{entry.name}</option>)}
      </Select>
      {rows.length > 12 && <Input value={filter} aria-label="过滤仓库路径" onChange={e => setFilter(e.target.value)} />}
      {visible.length > 200 && <p className="text-xs">显示前 200 个文件，可按路径缩小范围。</p>}
      <Select aria-label="模型文件" value={selected} onChange={e => inspect(e.target.value)}>
        <option value="">选择模型文件（{rows.length}）</option>
        {visible.slice(0, 200).map(({file: row, index}) => <option key={index} value={index}>
          {row.path}{row.fileId ? ' · #' + row.fileId : ''} · {bytesText(row.bytes)}
        </option>)}
        {file && !visible.slice(0, 200).some(row => String(row.index) === selected) && <option value={selected}>{file.path}</option>}
      </Select>
      {file && <div className="flex flex-wrap gap-2 items-center text-xs">
        <Badge>{bytesText(file.bytes)}</Badge>
        {file.requiresAuth && <Badge>官方源授权</Badge>}
        {header?.tensors && <Badge>{header.tensors} 张量</Badge>}
        {header?.layers && <Badge>{header.layers} 层</Badge>}
        {header?.architecture === 'adapter' && <Badge>适配器</Badge>}
        {header?.architecture === 'gguf' && <Badge>GGUF</Badge>}
        {header?.precisionBreakdown?.map(row => <Badge key={row.dtype}>{row.dtype}{dtypeTotal > 0 ? ' ' + (row.bytes / dtypeTotal * 100).toFixed(1) + '%' : ''}</Badge>)}
        {!header && file.precision && <Badge>{file.precision} · 目录标注</Badge>}
        {header?.architecture === 'sharded' && <Badge>{header.shards?.length ?? 0} 个分片</Badge>}
        {header?.architecture === 'sharded' && !header.precisionBreakdown && <Button type="button" size="sm"
          variant="ghost" disabled={busy} onClick={inspectShards}>读取分片精度</Button>}
        <Button type="button" size="sm" disabled={!header || busy || Boolean(shardBlocked)} onClick={choose}>加入启动资产</Button>
        {shardBlocked && header && <span>该分片索引目前无法在启动前复核。</span>}
      </div>}
    </>}
    {(busy || notice) && <p role="status" className="text-xs">{busy ? '正在查询源站…' : notice}</p>}
  </details>;
}
