import { expect, it } from 'vitest';
import type { RunRecord } from '@stelaxis/plugin-sdk';
import { resumeRoute } from '../src/workbench/resumeRoute.js';
import type { Hardware } from '../src/workbench/state.js';

it('keeps a live paused job on its monitor and never treats ambiguous identities as new allocation',()=>{
  const session={id:'id',name:'sample',accountId:'account',hardware:'L4' as const,status:'running'};
  const run={status:'paused',providerId:'fixture',config:{},session} as RunRecord;
  const row={...session,blocked:true,lock:'own pause'};
  const hardware:Hardware={usable:true,accountId:'account',balance:1,stale:false,sessions:[row]};
  const route=(next:Partial<Hardware>)=>resumeRoute(run,'fixture',{...hardware,...next});
  expect(route({})).toBe('monitor');
  expect(route({sessions:[]})).toBe('select');
  expect(route({accountId:'another',sessions:[]})).toBe('check');
  expect(route({sessions:[row,row]})).toBe('check');
  expect(route({sessions:[{...row,id:'new'}]})).toBe('check');
  expect(route({usable:false,sessions:[]})).toBe('check');
  expect(resumeRoute(run,'different',hardware)).toBe('check');
  expect(resumeRoute(run,'fixture')).toBe('check');
  expect(resumeRoute({...run,session:null},'fixture',hardware)).toBe('select');
});
