import { expect, it, vi } from 'vitest';
import type { ComputeSession, PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import { dispatchLaunch as dispatchVerified, LaunchOutcomeUnknown, LaunchOwnershipLost, recoverLaunch } from '../src/v3/launchHandshake.js';
import { follow } from '../src/v3/lifecycle.js';
import type { Stage } from '../src/v3/stageFiles.js';

const id = 'isolated-run';
const dispatchLaunch = (stage: Stage, key?: string) => dispatchVerified(stage, async () => {}, key);
const remoteRunDir = '/content/runs/'+id+'-1';
const success = {ok:true,exitCode:0,stdout:'STELAXIS_LAUNCH_FOUND',stderr:''};
type Patch = Parameters<PluginContext['runs']['updateRun']>[1];

function fixture(options: { protected?:boolean; reuse?:boolean } = {}) {
  const session: ComputeSession = {
    id:'session',name:'synthetic',providerId:'provider',accountId:'fixture',endpoint:'fixture-endpoint',
    hardware:options.protected?'G4':'L4',status:'running',startedAt:'fixture-instance',
    reused:options.reuse===true,autoStopAt:1800,watchdogArmed:true,
  };
  let owner: string | null = id;
  let row: RunRecord | null = {
    id, kind:'train', pluginId:'stelaxis.trainer-studio', engineId:'stelaxis.training-engine', providerId:session.providerId,
    title:'fixture',status:'uploading',session:{...session},remoteRunDir,logOffset:0,
    config:{launchAttempt:1,launchPending:false},metrics:{},autoStop:false,startedAt:1,updatedAt:1,finishedAt:null,
  };
  const exec = vi.fn(async (_session:ComputeSession,_script:string) => {
    expect(row?.config.launchPending).toBe(true);
    return success;
  });
  const completeStartup = vi.fn(async () => {});
  const update = vi.fn((_id:string,patch:Patch) => {
    if (!row) return null;
    row = {...row,...patch,config:{...row.config,...patch.config},metrics:{...row.metrics,...patch.metrics}};
    return row;
  });
  const logs = vi.fn();
  const logger = vi.fn();
  const ctx = {
    pluginId:'stelaxis.trainer-studio',
    runs:{getRun:() => row,updateRun:update,appendLog:logs,
      getSessionLockOwner:() => owner && {ownerRunId:owner,label:'test'}},
    logger:{warn:logger},
  } as unknown as PluginContext;
  const ctrl = {runId:id,abort:new AbortController(),cancelled:false,stopSessionRequested:false};
  const provider = {exec,completeStartup};
  const stage = {id,ctx,session,ctrl,remote:{remoteRunDir},
    job:{target:{provider,reuse:options.reuse?session:undefined}}} as unknown as Stage;
  return {
    stage,exec,completeStartup,update,logs,logger,session,
    current:() => row,remove:() => {row=null;},release:() => {owner=null;},
    replace:() => {row={...row!,config:{launchAttempt:2,launchPending:false},remoteRunDir:'/content/runs/'+id+'-2'};},
  };
}

it('rechecks the original approval after disarming and checks lock ownership again after approval',async () => {
  const revoked = fixture();
  let approved = true;
  revoked.completeStartup.mockImplementationOnce(async () => { approved = false; });
  await expect(dispatchVerified(revoked.stage,async () => {
    if (!approved) throw new Error('已撤销');
  }, 'startup-key')).rejects.toThrow('已撤销');
  expect(revoked.exec).not.toHaveBeenCalled();
  expect(revoked.current()?.config.launchPending).toBe(false);
  expect(revoked.stage.ctrl.launchDispatched).toBeUndefined();
  const lost = fixture();
  await expect(dispatchVerified(lost.stage,async () => { lost.release(); })).rejects.toBeInstanceOf(LaunchOwnershipLost);
  expect(lost.exec).not.toHaveBeenCalled();
});

it('requires a durable launchPending transition before sending the remote command',async () => {
  const f = fixture();
  f.update.mockReturnValueOnce(null);
  await expect(dispatchLaunch(f.stage)).rejects.toThrow('无法保存正式启动状态');
  expect(f.exec).not.toHaveBeenCalled();
  expect(f.stage.ctrl.launchDispatched).toBeUndefined();

  f.update.mockReturnValueOnce({...f.current()!,config:{launchAttempt:1,launchPending:true}});
  await expect(dispatchLaunch(f.stage)).rejects.toBeInstanceOf(LaunchOwnershipLost);
  expect(f.exec).not.toHaveBeenCalled();
});

it('does not dispatch if the record or owner disappears while disarming the startup timeout',async () => {
  const missing = fixture();
  missing.completeStartup.mockImplementationOnce(async () => {missing.remove();});
  await expect(dispatchLaunch(missing.stage,'startup-key')).rejects.toBeInstanceOf(LaunchOwnershipLost);
  expect(missing.exec).not.toHaveBeenCalled();

  const detached = fixture();
  detached.completeStartup.mockImplementationOnce(async () => {detached.release();});
  await expect(dispatchLaunch(detached.stage,'startup-key')).rejects.toBeInstanceOf(LaunchOwnershipLost);
  expect(detached.exec).not.toHaveBeenCalled();
});

it('preserves a pending owner after a lost completion write and can recover without repeating launch',async () => {
  const f = fixture();
  f.exec.mockImplementationOnce(async () => {
    f.update.mockReturnValueOnce(null);
    return success;
  });
  await follow(f.stage.ctx,new Map([[id,f.stage.ctrl]]),f.stage.ctrl,() => dispatchLaunch(f.stage));
  expect(f.stage.ctrl.launchDispatched).toBe(true);
  expect(f.current()).toMatchObject({status:'uploading',config:{launchPending:true}});
  expect(f.logs).toHaveBeenCalledWith(id,'warn',expect.stringContaining('正式启动结果未确认'));
  expect(f.exec.mock.calls[0]?.[1]).toContain('.launch-claimed');

  Object.assign(f.stage.ctrl,{provider:f.stage.job.target.provider});
  f.exec.mockResolvedValueOnce({...success,ok:false,exitCode:1});
  await expect(recoverLaunch(f.stage,f.stage.ctrl)).rejects.toBeInstanceOf(LaunchOutcomeUnknown);
  expect(f.current()).toMatchObject({status:'uploading',config:{launchPending:true}});
  f.exec.mockResolvedValueOnce({...success,stdout:'STELAXIS_LAUNCH_FOUND'});
  await recoverLaunch(f.stage,f.stage.ctrl);
  expect(f.current()).toMatchObject({status:'running',config:{launchPending:false}});
  expect(f.exec.mock.calls.slice(1).every(([,script]) => !script.includes('setsid'))).toBe(true);
});

it('preserves pending when transport success omits the launch receipt',async () => {
  const f = fixture();
  f.exec.mockResolvedValueOnce({...success,stdout:''});
  await expect(dispatchLaunch(f.stage)).rejects.toBeInstanceOf(LaunchOutcomeUnknown);
  expect(f.current()).toMatchObject({status:'uploading',config:{launchPending:true}});
});

it('does not attach a late remote result to a removed owner, record or newer attempt',async () => {
  for (const changed of ['release','remove','replace'] as const) {
    const f = fixture();
    f.exec.mockImplementationOnce(async () => {f[changed]();return success;});
    await follow(f.stage.ctx,new Map([[id,f.stage.ctrl]]),f.stage.ctrl,() => dispatchLaunch(f.stage));
    expect(f.stage.ctrl.launchDispatched).toBe(true);
    expect(f.update).toHaveBeenCalledTimes(1);
    expect(f.logger).toHaveBeenCalledWith(expect.stringContaining('正式启动结果未确认'));
  }
});

it('preserves protected and reused session settings and honors cancellation before dispatch',async () => {
  for (const options of [{protected:true},{reuse:true}]) {
    const f = fixture(options);
    await dispatchLaunch(f.stage,'startup-key');
    expect(f.completeStartup).not.toHaveBeenCalled();
    expect(f.session.watchdogArmed).toBe(true);
  }
  const f = fixture();
  f.completeStartup.mockImplementationOnce(async () => {f.stage.ctrl.abort.abort();});
  await expect(dispatchLaunch(f.stage,'startup-key')).rejects.toThrow();
  expect(f.exec).not.toHaveBeenCalled();
  expect(f.current()?.config.launchPending).toBe(false);

  const midAbort = fixture();
  const baseUpdate = midAbort.update.getMockImplementation()!;
  midAbort.update.mockImplementationOnce((runId, patch) => {
    const res = baseUpdate(runId, patch);
    midAbort.stage.ctrl.abort.abort();
    return res;
  });
  await expect(dispatchLaunch(midAbort.stage)).rejects.toThrow();
  expect(midAbort.exec).not.toHaveBeenCalled();
  expect(midAbort.stage.ctrl.launchDispatched).toBeUndefined();
  expect(midAbort.current()?.config.launchPending).toBe(false);
});
