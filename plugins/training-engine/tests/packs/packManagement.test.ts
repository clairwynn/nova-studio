import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {afterEach,expect,it,vi} from 'vitest';
import {fixture,manifest,contents,writeFixture} from './fixtures.js';
import {listManagedTemplates} from '../../src/packManagementRoutes.js';
import {parsePackManifest} from '../../src/packs/manifest.js';
import {createPublicGitAdapter} from '../../src/packs/packGit.js';
import {PackError} from '../../src/packs/packSecurity.js';

function runPython(args: string[], timeoutMs = 30_000): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    const timer = setTimeout(() => { child.kill(); reject(new Error('python timed out')); }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

const locations:ReturnType<typeof fixture>[]=[];
const setup=(...inputs:Parameters<typeof fixture>)=>{
  const data=fixture(...inputs);
  locations.push(data);return data;
};
afterEach(()=>{
  vi.restoreAllMocks();
  while(locations.length)locations.pop()!.dispose();
});
const consent=(row:Awaited<ReturnType<ReturnType<typeof fixture>['store']['reviewModelPack']>>)=>
  ({packId:row.meta.id,installationId:row.installationId,sha256:row.sha256,accepted:true as const});

it('hot-imports a descriptive external ID, binds approved bytes and reaches runtime without executing the adapter',async()=>{
  const {store,root}=setup();
  const id='my_moss_series';
  const file=path.join(root,'declarative');
  const input={...manifest(id,'studio_moss'),execution:'declarative' as const,adapterFamily:'moss_image' as const,alignment:32};
  writeFixture(file,new Map([['pack.json',Buffer.from(JSON.stringify(input))],['README.md',Buffer.from('portable metadata')]]));
  await store.importModelPack({kind:'local_dir',pathOrUrl:file});
  expect((await store.listCatalog()).packs.find(item=>item.id===id)).toMatchObject({
    family:'studio_moss',execution:'declarative',inspectionFamily:'moss_image',trust:'pending',
  });
  const review=await store.reviewModelPack(id);
  expect(review.files.map(row=>row.path)).toEqual(['README.md','pack.json']);
  await expect(store.resolveForTraining(id)).rejects.toMatchObject({code:'PACK_CONFIRMATION_REQUIRED'});
  await store.confirmModelPack(consent(review));
  const snapshot=store.resolveForTrainingSync(id);
  expect(snapshot.contents.get('adapter.py')?.toString()).toContain('do not execute during inspection');
  expect((await store.listCatalog()).packs.find(item=>item.id===id)?.trust).toBe('approved');
  const isolated=path.join(root,'runtime-fixture'),pack=path.join(isolated,'model_packs','builtin',id);
  writeFixture(pack,new Map(snapshot.contents));
  const job=path.join(root,'job');
  fs.mkdirSync(job);
  fs.writeFileSync(path.join(job,'config.json'),JSON.stringify({schemaVersion:3,mode:'engine',modelPackId:id}));
  fs.writeFileSync(path.join(job,'assets.json'),JSON.stringify({repo:'synthetic'}));
  const python=String.raw`import pathlib,sys,json
def guard(event,argv):
    if event in ("socket.connect","socket.getaddrinfo"):raise AssertionError("unexpected network")
sys.addaudithook(guard)
sys.path.insert(0,sys.argv[1])
from types import SimpleNamespace
from stelaxis_train import config
config.BASE=pathlib.Path(sys.argv[2])
root=pathlib.Path(sys.argv[3])
pack=config.BASE/"model_packs"/"builtin"/"my_moss_series"
host=root/"_host_config.json"
host.write_text(json.dumps(dict(mode="engine",runtimePackSha256=config.pack_digest(pack))),encoding="utf8")
args=SimpleNamespace(run_dir=root,config=root/"config.json",assets=root/"assets.json",command="inspect")
result=config.load_job(args)
assert result.family=="moss_image" and result.pack_alignment==32
assert result.config["modelPackId"]=="my_moss_series"
(pack/"README.md").write_text("modified",encoding="utf8")
try:config.load_job(args)
except ValueError as err:assert "changed since host approval" in str(err)
else:raise AssertionError("README was not covered")
`;
  const runtime=fileURLToPath(new URL('../../runtime/',import.meta.url));
  const run=await runPython(['-I','-B','-S','-X','utf8','-c',python,runtime,isolated,job]);
  expect(run.status,run.stderr).toBe(0);
  await store.revoke(id,consent(review));
  await expect(store.resolveForTraining(id)).rejects.toMatchObject({code:'PACK_CONFIRMATION_REQUIRED'});
},45_000);

it('shows a foreign video family and its template while preventing native execution',async()=>{
  const {root,store}=setup();
  const input={...manifest('clip_catalog','outside_clip'),modality:'video' as const,execution:'catalog' as const,templateFile:'examples/template.json'};
  const source=path.join(root,'clip');
  const template={id:'example_clip',name:'合成模板',scriptMode:{launchCommand:'python -V'}};
  writeFixture(source,new Map([['pack.json',Buffer.from(JSON.stringify(input))],
    ['README.md',Buffer.from('video metadata')],['examples/template.json',Buffer.from(JSON.stringify(template))]]));
  await store.importModelPack({kind:'local_dir',pathOrUrl:source});
  const result=await store.reviewModelPack(input.id);
  expect(result.meta).toMatchObject({modality:'video',family:'outside_clip',execution:'catalog'});
  expect(result.meta.inspectionFamily).toBeUndefined();
  expect(JSON.parse(store.exportTemplate(input.id).text)).toEqual(template);
  await expect(store.resolveForTraining(input.id)).rejects.toMatchObject({code:'PACK_RUNTIME_UNSUPPORTED'});
});

it('keeps approval and original bytes through a failed upgrade, then swaps after reviewing the candidate',async()=>{
  const {root,store,source,userDir}=setup();
  await store.importModelPack(source);
  const id='community_moss',original=await store.reviewModelPack(id);
  await store.confirmModelPack(consent(original));
  const version=path.join(root,'v2');
  const files=contents({...manifest(),version:'2.0.0'});
  files.set('README.md',Buffer.from('review this new README'));
  writeFixture(version,files);
  const staged=await store.stageUpgrade(id,{kind:'local_dir',pathOrUrl:version});
  expect(staged.previous.version).toBe('1.0.0');
  expect(store.preview(id,'README.md',staged.candidateId).text).toContain('new README');
  expect((await store.reviewModelPack(id)).approved).toBe(true);
  const rename=fs.renameSync.bind(fs);
  const mocked=vi.spyOn(fs,'renameSync').mockImplementation((from,to)=>{
    if(path.basename(String(from)).startsWith('.pending-')&&String(to)===path.join(userDir,id))throw new Error('locked');
    rename(from,to);
  });
  expect(()=>store.commitUpgrade(id,staged.candidateId,consent(staged.review))).toThrow();
  mocked.mockRestore();
  expect((await store.reviewModelPack(id)).sha256).toBe(original.sha256);
  const committed=store.commitUpgrade(id,staged.candidateId,consent(staged.review));
  expect(committed.review).toMatchObject({approved:true,meta:{id,version:'2.0.0'}});
  expect(fs.existsSync(path.join(userDir,'.approvals',original.installationId+'.json'))).toBe(false);
  expect(fs.existsSync(path.join(committed.previousPath,'README.md'))).toBe(true);
  expect((await store.listCatalog()).packs.find(item=>item.id===id)?.trust).toBe('approved');
  fs.writeFileSync(path.join(userDir,id,'README.md'),'changed after installation');
  const damaged=(await store.listCatalog()).damagedPacks.find(row=>row.id===id)!;
  expect(damaged).toMatchObject({code:'PACK_INTEGRITY',removable:true});
  const recovered=await store.recoverDamaged(id,damaged.fingerprint,{kind:'local_dir',pathOrUrl:version});
  expect(recovered.pack).toMatchObject({id,trust:'pending'});
  expect(fs.readFileSync(path.join(recovered.previousPath,'README.md'),'utf8')).toBe('changed after installation');
  expect((await store.reviewModelPack(id)).approved).toBe(false);

});

it('uses official immutable hub paths and a public self-hosted archive interface',async()=>{
  const revision='4'.repeat(40),bytes=contents();
  const reader=vi.fn(async(url:URL)=>{
    if(url.hostname==='huggingface.co'&&url.pathname.includes('/tree/'))
      return Buffer.from(JSON.stringify([...bytes].map(([file,b])=>({type:'file',path:file,size:b.length}))));
    if(url.hostname==='huggingface.co'&&url.pathname.includes('/resolve/'+revision+'/')){
      return bytes.get(decodeURIComponent(url.pathname.split('/resolve/'+revision+'/')[1]!))!;
    }
    if(url.hostname==='git.example.test'&&url.pathname.endsWith('/archive.zip')){
      expect(url.searchParams.get('sha')).toBe(revision);
      const {zipFixture}=await import('./fixtures.js');
      return zipFixture(bytes);
    }
    return Buffer.from(JSON.stringify({sha:revision}));
  });
  const adapter=createPublicGitAdapter(reader);
  expect((await adapter.readFiles!('https://huggingface.co/demo/fixture')).files).toEqual(bytes);
  expect((await adapter.readArchive('https://git.example.test/team/nested/fixture','main')).revision).toBe(revision);
  expect(reader.mock.calls.some(([url])=>url.pathname.startsWith('/api/v4/projects/'))).toBe(true);
});

it('isolates a damaged template and keeps the usable catalog visible',()=>{
  const {root}=setup();
  const directory=path.join(root,'scripts');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory,'broken.json'),'{');
  fs.writeFileSync(path.join(directory,'usable.json'),JSON.stringify({id:'usable',name:'合成',scriptMode:{launchCommand:'python -V'}}));
  const result=listManagedTemplates(directory);
  expect(result.templates.some(row=>row.id==='usable')).toBe(true);
  expect(result.damagedTemplates).toMatchObject([{id:'broken',removable:true}]);
});

it('preserves Git HTTP error categories and validates PackAssetSpecSchema fields and safe defaults',async()=>{
  const makeErr=(code:string,status:number)=>new PackError(code,'err',status);
  for(const [code,status] of [['PACK_GIT_AUTH',401],['PACK_GIT_AUTH',403],['PACK_GIT_NOT_FOUND',404],['PACK_GIT_RATE_LIMIT',429],['PACK_GIT_TIMEOUT',504]] as const){
    const adapter=createPublicGitAdapter(vi.fn(async()=>{throw makeErr(code,status);}));
    await expect(adapter.latestRef('https://git.example.test/org/pack','main')).rejects.toMatchObject({code,statusCode:status});
  }
  const parsed=parsePackManifest({
    ...manifest('edit_pack','studio_edit'),modality:'edit',
    assets:[{
      role:'text_conditioner',label:'Conditioner',expectedFilename:'cond.safetensors',
      sourceType:'huggingface',repoOrUrl:'org/edit-model',mirrorUrl:'https://mirror.example.org/cond.safetensors',
    }],
  });
  expect(parsed.assets[0]).toMatchObject({
    role:'auxiliary',componentRole:'text_conditioner',precision:'unknown',required:true,
    expectedFilename:'cond.safetensors',mirrorUrl:'https://mirror.example.org/cond.safetensors',
  });
  expect(()=>parsePackManifest({...manifest(),defaults:{optimizer:{type:'os.system'}}})).toThrow(PackError);
});
