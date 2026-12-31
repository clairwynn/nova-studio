import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { runWslScript } from '../src/wslTransport.js';

const spawnFake = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({spawn: spawnFake}));
afterEach(()=>{vi.useRealTimers();spawnFake.mockReset();});

it.each([false,true])('gives the command group its TERM grace before a host fallback (responsive=%s)',async responsive=>{
  vi.useFakeTimers();
  const signal=new AbortController();
  const stdin=Object.assign(new EventEmitter(),{end:vi.fn()});
  const child=Object.assign(new EventEmitter(),{stdin,stdout:new EventEmitter(),stderr:new EventEmitter(),kill:vi.fn()});
  spawnFake.mockReturnValue(child);
  const done=runWslScript('synthetic','mock-command',{signal:signal.signal,supervise:true,timeoutMs:161000});
  signal.abort();
  expect(stdin.end).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10000);
  expect(child.kill).not.toHaveBeenCalled();
  if(responsive)child.emit('close',130);
  await vi.advanceTimersByTimeAsync(2000);
  expect(child.kill).toHaveBeenCalledTimes(responsive?0:1);
  expect(await done).toMatchObject({ok:false,exitCode:responsive?130:-1});
  expect(vi.getTimerCount()).toBe(0);
});

it('does not dispatch a previously cancelled request',async()=>{
  const signal=new AbortController();
  signal.abort();
  expect((await runWslScript('synthetic','mock-command',{signal:signal.signal,supervise:true})).ok).toBe(false);
  expect(spawnFake).not.toHaveBeenCalled();
});
