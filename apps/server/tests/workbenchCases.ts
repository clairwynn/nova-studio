import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { expect,it } from 'vitest';
import type { HostWorld } from './v3-trainer-lifecycle.test.js';

const plugin='stelaxis.training-engine';
type Document=Record<string,unknown>;
type Snapshot={scope:string;draft:{engine:{config:Document};script:{config:Document};mode:string}|null;
  presets:{name:string;id:string}[];defaults:{engine:Document;script:Document;dataset:Document}};
async function read(h:HostWorld):Promise<Snapshot> {
  const r=await h.current().app.inject({method:'GET',headers:{host:'127.0.0.1:8675'},url:'/api/plugins/'+plugin+'/workbench'});
  expect(r.statusCode,r.body.slice(0,120)).toBe(200);
  return r.json() as Snapshot;
}
export function registerWorkbenchTests(boot:(actual:boolean)=>Promise<HostWorld>){
  it('keeps both drafts and presets encrypted through SQLite reopen and refuses older writes',async()=>{
    const h=await boot(true);
    const initial=await read(h);
    const d=initial.defaults, name='workbench-body-canary';
    const engine={...d.engine,jobName:name,modelPackId:'anima',datasets:[{...d.dataset,id:'离线示例'}]};
    const script={...d.script,jobName:'independent-script'};
    const draft={mode:'script',updatedAt:100,engine:{config:engine,settings:{}},script:{config:script,settings:{}}};
    const post=(url:string,data:Document)=>h.post(url,data,plugin);
    expect((await post('/workbench',draft)).body.saved).toBe(true);
    expect((await post('/workbench',{...draft,mode:'engine',updatedAt:99})).body.saved).toBe(false);
    const unsafe={...draft,updatedAt:101,script:{config:{password:'unencrypted'},settings:{}}};
    expect((await post('/workbench',unsafe)).status).toBe(400);
    expect((await post('/presets',{name,group:'basic',config:engine})).status).toBe(200);
    const db=new DatabaseSync(path.join(h.input,'..','db','stelaxis.db'),{readOnly:true});
    try{
      const settings=db.prepare("SELECT value_json,is_secret FROM settings WHERE key IN ('training-workbench-3','training-presets-3')").all();
      expect(settings).toHaveLength(2);
      for(const row of settings){
        expect(row.is_secret).toBe(1);
        expect(String(row.value_json)).not.toContain(name);
        expect(String(row.value_json)).toMatch(/^sx3:aes-gcm:/);
      }
    } finally {db.close();}
    await h.reopen();
    const current=await read(h);
    expect(current.scope).toBe(initial.scope);
    expect(current.draft).toMatchObject(draft);
    expect(current.presets[0]?.name).toBe(name);
    const applied=await post('/presets/'+current.presets[0]!.id+'/apply',{config:{...engine,jobName:'old',datasets:[{id:'kept'}]}});
    expect(applied.body).toMatchObject({ok:true,config:{jobName:name,datasets:[{id:'kept'}]}});
    const catalog=await h.post('/v3/catalog',{});
    expect(catalog.body).toMatchObject({engine:true,storage:false,drive:false,workflow:true});
    expect(h.mock.state.acquired).toBe(0);
  },30000);

  it('applies the same caption and pair safety before a direct local folder can launch',async()=>{
    const h=await boot();
    const raw=h.payload(), original=raw.extraConfig.stelaxisV3;
    const direct={...raw,datasetId:undefined,datasetProviderId:undefined,extraConfig:{...raw.extraConfig,
      stelaxisV3:{...original,datasets:[{...original.datasets[0],id:undefined,localPath:h.input}]}}};
    fs.renameSync(path.join(h.input,'a.txt'),path.join(h.input,'a.TXT'));
    const preview=await h.post('/v3/preflight',direct);
    expect(preview.status,JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.risks).not.toContainEqual(expect.objectContaining({code:'MISSING_CAPTION'}));
    fs.writeFileSync(path.join(h.input,'a.TXT'),Buffer.from([0xc3,0x28]));
    expect((await h.post('/v3/preflight',direct)).body.error).toMatch(/UTF-8|标注/);
    fs.writeFileSync(path.join(h.input,'a.TXT'),'caption');
    fs.mkdirSync(path.join(h.input,'_原图'));
    fs.writeFileSync(path.join(h.input,'_原图','unused.webm'),'ignored');
    expect((await h.post('/v3/preflight',direct)).status).toBe(200);
    fs.copyFileSync(path.join(h.input,'a.png'),path.join(h.input,'b_src.png'));
    expect((await h.post('/v3/preflight',direct)).body.error).toMatch(/配对/);
    expect(h.mock.state.acquired).toBe(0);
  },30000);

  it('localizes syntax failures without exposing source fragments and binds a lock to the full source',async()=>{
    const h=await boot(true);
    const config=(await read(h)).defaults.engine;
    const request=(content:string,format='json',unlock=false)=>h.post('/workbench/source',{config,content,format,unlock},plugin);
    for(const [format,data] of [['json','{\n"canary_field":!\n}'],['yaml','canary_field: 1\ncanary_field: 2'],['toml','canary_field = 2\n]']] as const){
      const r=await request(data,format);
      expect(r.body).toMatchObject({ok:false,line:2});
      expect(JSON.stringify(r.body)).not.toContain('canary_field');
    }
    const locked='{"mode":"engine","modelPackId":"krea2","steps":308}';
    expect((await request(locked)).body).toMatchObject({ok:true,config:{steps:308,rawOverride:{locked:true,content:locked}}});
    expect((await request(locked,'json',true)).body).toMatchObject({ok:true,config:{steps:308,rawOverride:{locked:false}}});
    expect(h.mock.state.acquired).toBe(0);
  },30000);
}
