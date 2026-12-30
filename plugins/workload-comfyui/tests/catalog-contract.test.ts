import { expect, it, vi } from 'vitest';
import { catalogAsset, createCatalogClient, type CatalogFiles } from '../src/catalogContract.js';
import { validateCloudAsset, verifyCloudAsset } from '../src/assetPreflight.js';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';

const revision = 'f'.repeat(40);
const sha256 = 'a'.repeat(64);
const weight = {path:'vae/weights.safetensors', bytes:580, requiresAuth:false, sha256};

it('preserves the exact catalog file and only pins Hugging Face commits', () => {
  const tree: CatalogFiles = {ok:true, source:'hf', repo:'owner/model', revision:'main', commit:revision,
    requiresAuth:false, files:[weight], branches:[]};
  expect(catalogAsset(tree, weight, 'vae', false)).toEqual({
    role:'vae', sourceType:'huggingface', repoOrUrl:'owner/model', filename:'vae/weights.safetensors',
    revision, sha256, approxBytes:580, requiresAuth:false, targetSubdir:'',
  });
  expect(catalogAsset({...tree, source:'modelscope'}, weight, 'vae', false)).toMatchObject({revision:'main'});
  expect(() => catalogAsset(tree, {...weight, path:'missing.safetensors'}, 'vae', false)).toThrow();
});

it('allows an exact Civitai file selector and rejects eager or nonofficial authorization', () => {
  const selected = {...weight, path:'weights.safetensors', fileId:'42', requiresAuth:true,
    sourceUrl:'https://civitai.com/api/download/models/12?fileId=42'};
  const tree: CatalogFiles = {ok:true, source:'civitai', repo:'50', revision:'12', requiresAuth:true, files:[selected], branches:[]};
  expect(() => catalogAsset(tree, selected, 'lora', false)).toThrow('凭据');
  const asset = catalogAsset(tree, selected, 'lora', true);
  expect(asset).toMatchObject({role:'lora_base', repoOrUrl:selected.sourceUrl, targetSubdir:'loras', requiresAuth:true});
  expect(() => validateCloudAsset(asset)).not.toThrow();
  expect(() => validateCloudAsset({...asset, repoOrUrl:asset.repoOrUrl+'&token=fixture'})).toThrow();
  expect(() => validateCloudAsset({...asset, repoOrUrl:asset.repoOrUrl.replace('civitai.com', 'example.invalid')})).toThrow();
});

it('requests header inspection at the selected commit and leaves the auth query off by default', async () => {
  const payload = {ok:true, filename:weight.path, header: {architecture:'weights', tensors:2,
    precisionBreakdown:[{dtype:'BF16', tensors:2, bytes:128}]}};
  const fetchJson = vi.fn().mockResolvedValue(payload);
  const client = createCatalogClient({fetchJson} as Pick<PluginClientHost,'fetchJson'>);
  const tree: CatalogFiles = {ok:true, source:'hf', repo:'owner/model', revision:'main', commit:revision,
    requiresAuth:false, files:[weight], branches:[]};
  const signal = new AbortController().signal;
  expect(await client.inspect(tree, weight, false, signal)).toEqual(payload.header);
  const request = new URL(fetchJson.mock.calls[0]![0], 'http://localhost');
  expect(request.searchParams.get('filename')).toBe(weight.path);
  expect(request.searchParams.get('revision')).toBe(revision);
  expect(request.searchParams.has('auth')).toBe(false);
});

it('blocks before allocation on a changed frozen commit or an unverified shard index', async () => {
  const asset = {role:'vae', sourceType:'huggingface', repoOrUrl:'owner/model', filename:weight.path,
    requiresAuth:false, revision, targetSubdir:''} as const;
  const checkSourceAccess = vi.fn().mockResolvedValue({ok:true, detail:'fixture', metadata:{repoCommit:'2'.repeat(40)}});
  await expect(verifyCloudAsset({checkSourceAccess}, asset, {})).rejects.toThrow('提交');
  checkSourceAccess.mockResolvedValue({ok:true, detail:'fixture', metadata:{repoCommit:revision, shardIndexVerified:true}});
  await expect(verifyCloudAsset({checkSourceAccess}, {...asset, filename:'MODEL.SAFETENSORS.INDEX.JSON'}, {}))
    .rejects.toThrow('分片');
});

it('accepts only server-verified siblings of the selected index and freezes exact transfer identities', async () => {
  const asset = {role:'transformer', sourceType:'huggingface', repoOrUrl:'owner/model',
    filename:'weights/model.safetensors.index.json', requiresAuth:true, revision, targetSubdir:'checkpoints',
    approxBytes:99999, sha256} as const;
  const signal = new AbortController().signal;
  const checkSourceAccess = vi.fn().mockResolvedValue({ok:true, detail:'fixture',
    metadata:{repoCommit:revision, contentLength:64}});
  const index = {revision, indexSha256:sha256, indexBytes:64};
  const shards = [
    {filename:'weights/1.safetensors', approxBytes:256, requiresAuth:true},
    {filename:'weights/2.safetensors', approxBytes:512, requiresAuth:false},
  ];
  const inspectCatalogShardIndex = vi.fn().mockResolvedValue({...index, shards});
  const storage = {checkSourceAccess, inspectCatalogShardIndex};
  const result = await verifyCloudAsset(storage, asset, {preferMirror:true, signal});
  expect(checkSourceAccess).toHaveBeenCalledWith(expect.objectContaining({requiresAuth:true, preferMirror:false, signal}));
  expect(inspectCatalogShardIndex).toHaveBeenCalledWith(expect.objectContaining({filename:asset.filename, revision}), {signal});
  expect(result.approxBytes).toBe(832);
  expect(result.files).toEqual([
    {...asset, ...shards[0], sha256:undefined}, {...asset, ...shards[1], sha256:undefined},
    {...asset, sha256, approxBytes:64},
  ]);

  inspectCatalogShardIndex.mockResolvedValue({...index, shards:[{...shards[0], filename:'weights/../escape.safetensors'}]});
  await expect(verifyCloudAsset(storage, asset, {signal})).rejects.toThrow('无效路径');
  inspectCatalogShardIndex.mockResolvedValue({...index, shards:[]});
  await expect(verifyCloudAsset(storage, asset, {signal})).rejects.toThrow();
  inspectCatalogShardIndex.mockResolvedValue({...index, shards});
  await expect(verifyCloudAsset(storage, {...asset, requiresAuth:false}, {signal})).rejects.toThrow('未经授权');
});

it('reports the combined real precision across exact catalog shards', async () => {
  const first = {...weight, path:'weights/first.safetensors'};
  const second = {...weight, path:'weights/second.safetensors'};
  const tree: CatalogFiles = {ok:true, source:'hf', repo:'owner/model', revision:'main', commit:revision,
    requiresAuth:false, files:[first,second], branches:[]};
  const fetchJson = vi.fn()
    .mockResolvedValueOnce({ok:true, filename:first.path, header:{architecture:'weights', tensors:2,
      precisionBreakdown:[{dtype:'BF16', bytes:64, tensors:2}]}})
    .mockResolvedValueOnce({ok:true, filename:second.path, header:{architecture:'weights', tensors:1, layers:8,
      precisionBreakdown:[{dtype:'F32', bytes:16, tensors:1}]}});
  const client = createCatalogClient({fetchJson} as Pick<PluginClientHost,'fetchJson'>);
  const index = {architecture:'sharded', shards:[first.path,second.path], tensors:3} as const;
  const result = await client.shardPrecision(tree,{...index,shards:[...index.shards]},false,new AbortController().signal);
  expect(result).toMatchObject({precision:'BF16', layers:8, tensors:3, precisionBreakdown:[
    {dtype:'BF16', bytes:64, tensors:2},{dtype:'F32', bytes:16, tensors:1},
  ]});
});

it('offers cached assets only with a known role, target and source revision', async () => {
  const {buildCloudModelOptions} = await import('../src/ui/comfyTypes.js');
  const legacy = {key:'legacy', repoOrUrl:'owner/model', location:'fixture', sizeBytes:8, updatedAt:1};
  const verified = {...legacy, key:'verified', role:'vae', sourceType:'huggingface', revision,
    filename:'components/weight.safetensors', targetSubdir:'vae', sha256, requiresAuth:true} as const;
  const options = buildCloudModelOptions(null, [legacy, verified]);
  expect(options.filter(option => option.cached)).toEqual([expect.objectContaining({
    id:'cache:verified', asset:expect.objectContaining({role:'vae', targetSubdir:'vae', revision, filename:verified.filename, sha256}),
  })]);
});
