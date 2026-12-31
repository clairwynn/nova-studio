import { expect, it, vi } from 'vitest';
import type { ComputeSession, RunRecord } from '@stelaxis/plugin-sdk';
import type { Stage } from '../src/v3/stageFiles.js';
import { launch } from '../src/v3/launch.js';

// No remote input or provider. Use the production bundle, upload and dispatch
// ordering, with a revocation injected at each async boundary.
vi.mock('../src/v3/stageFiles.js', async (load) => ({
  ...(await load<typeof import('../src/v3/stageFiles.js')>()),
  stageInputs: async (_stage:Stage, prepare?:()=>Promise<void>) => { await prepare?.(); },
}));

it.each(['upload', 'install', 'script', 'disarm', 'allowed'])('rechecks the sealed bundle at %s', async point => {
  const id='test-approval', root='/content/runs/'+id+'-1';
  const session:ComputeSession={
    id:'synthetic', providerId:'offline', accountId:'fixture', name:'training', endpoint:'isolated-session',
    hardware:'L4', reused:false, status:'running', startedAt:'2026-12-27T10:00:00Z', autoStopAt:1800, watchdogArmed:true,
  };
  const run: RunRecord={
    id, kind:'train', pluginId:'stelaxis.trainer-studio', providerId:'offline', engineId:'stelaxis.training-engine',
    session, remoteRunDir:root, status:'uploading', config:{launchAttempt:1,launchPending:false},
    title:'synthetic approval',logOffset:0,metrics:{},autoStop:false,startedAt:1,updatedAt:1,finishedAt:null,
  };
  const commands:string[]=[];
  let approved=true;
  const provider={
    async exec(_s:unknown,cmd:string) {
      if(!cmd.startsWith('chmod '))commands.push(cmd.includes('.launch-claimed')?'launch':cmd);
      if(point==='install' && cmd==='install')approved=false;
      return {ok:true,exitCode:0,stdout:'STELAXIS_LAUNCH_FOUND',stderr:''};
    },
    async uploadFile(_s:unknown,_from:string,to:string) {
      if(point==='upload' && to.endsWith('/runtime.pack'))approved=false;
      if(point==='script' && to.endsWith('/_run_train.sh'))approved=false;
    },
    async completeStartup() { if(point==='disarm')approved=false; },
  };
  const engine={
    buildLaunchBundle:vi.fn(()=>({
      files:[{remotePath:root+'/runtime.pack',content:'fixture'}],install:'install',start:'launch',
      probe:'probe',revalidate:()=>{if(!approved)throw new Error('执行授权已撤销');},
    })),
  };
  const ctx={
    pluginId:run.pluginId,registry:{getTrainingEngine:()=>engine},
    runs:{getRun:()=>run,getSessionLockOwner:()=>({ownerRunId:id}),
      updateRun:(_id:string,patch:Partial<RunRecord>)=>{
        Object.assign(run,{...patch,config:{...run.config,...patch.config}});
        return run;
      }},
  };
  const stage={id,session,ctx,ctrl:{abort:new AbortController()},remote:{remoteRunDir:root,remoteDatasetDir:root+'/datasets'},
    job:{engine,target:{provider},smoke:point==='install',
      sources:[{id:'fixture',name:'fixture'}],plan:{mode:'engine',config:{},datasets:[{resolution:[768]}]}},
  } as unknown as Stage;
  if(point==='allowed'){
    await launch(stage,'local-test');
    expect(commands).toEqual(['install','launch']);
    expect(run.status).toBe('running');
  } else {
    await expect(launch(stage,'local-test')).rejects.toThrow('执行授权已撤销');
    expect(commands).toEqual(point==='upload'?[]:['install']);
    expect(run.config.launchPending).toBe(false);
    expect(stage.ctrl.launchDispatched).toBeUndefined();
  }
  expect(engine.buildLaunchBundle).toHaveBeenCalledTimes(1);
});
