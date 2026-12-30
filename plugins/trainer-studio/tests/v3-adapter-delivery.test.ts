import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import type { ComputeProvider, ComputeSession, PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import { executeDeliveryTransaction } from '../src/delivery.js';

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
function tensor(n: number) {
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(72n);
  const header = Buffer.from(JSON.stringify({ w: { dtype:'F32', shape:[1], data_offsets:[0,4] } }).padEnd(72));
  return Buffer.concat([len, header, Buffer.from([n,0,0,0])]);
}
const posix = (p: string) => p.replaceAll('\\','/').replace(/^([A-Z]):/i, (_, d: string) => '/' + d.toLowerCase());

it('verifies the complete adapter package locally and on the backup target with the real shell scripts', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'sx-export-'));
  const remote = path.join(root, 'run'), output = path.join(remote, 'output');
  const name = 'adapter_step1_0123456789abcd', prefix = path.join('exports', name);
  const folder = path.join(output, prefix);
  const native = tensor(1);
  fs.mkdirSync(path.join(folder, 'transformer'), {recursive:true});
  fs.writeFileSync(path.join(output, name + '.safetensors'), native);
  fs.writeFileSync(path.join(remote,'train.log'),'step=1');
  const config = Buffer.from(JSON.stringify({
    peft_type:'LORA', bias:'none', inference_mode:true, r:4, lora_alpha:4, lora_dropout:0, target_modules:['attn.q_proj'],
    rank_pattern:{}, alpha_pattern:{}, use_rslora:false, use_dora:false,
  }));
  const configPath = 'transformer/adapter_config.json';
  const parts = { [configPath]:config,'transformer/adapter_model.safetensors':tensor(2),'pytorch_lora_weights.safetensors':tensor(3) };
  const manifest = Buffer.from(JSON.stringify({ step:1, components:['transformer'], files:Object.fromEntries(
    Object.entries(parts).map(([k, b]) => [k, {sha256:hash(b),size:b.length}])) }));
  for (const [k,b] of Object.entries({...parts,'adapter_manifest.json':manifest})) fs.writeFileSync(path.join(folder,k),b);
  fs.writeFileSync(path.join(folder,'unrelated.json'),'{}');
  const run: RunRecord = { pluginId:'stelaxis.trainer-studio',providerId:'fixture',session:null,logOffset:0,
    autoStop:false,startedAt:1,updatedAt:2,finishedAt:null,id:'test-1',kind:'train',title:'adapter',status:'finishing',engineId:'stelaxis.training-engine',
    config:{jobName:'adapter',modelPackId:'krea2',mode:'engine',extraConfig:{stelaxisV3:{outputFormat:'diffusers'}}},
    metrics:{step:1,loss:0.1,telemetry:{status:'completed',step:1,checkpointPath:posix(output)+'/'+name+'.safetensors',
      checkpointSha256:hash(native),adapterManifestSha256:hash(manifest)}} };
  const emit = vi.fn();
  const ctx = {appDataRoot:root,settings:{get:()=>'',getCore:()=>''},registry:{},events:{emit},
    runs:{getRun:()=>run,updateRun:()=>run,appendLog:vi.fn()}} as unknown as PluginContext;
  const provider = {
    async exec(_s: ComputeSession, script: string) {
      expect(script).not.toContain('google.colab');
      const shell = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/bin/bash';
      const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(shell, ['--noprofile','--norc','-s'], { stdio: ['pipe','pipe','pipe'], windowsHide: true });
        let stdout = '', stderr = '', timedOut = false;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (c: string) => { stdout += c; });
        child.stderr.on('data', (c: string) => { stderr += c; });
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 60000);
        child.stdin.on('error', () => {});
        child.stdin.end(script);
        child.on('error', (err) => { clearTimeout(timer); reject(err); });
        child.on('close', (code) => { clearTimeout(timer); resolve({ status: timedOut ? null : code, stdout, stderr }); });
      });
      return {ok:r.status===0,exitCode:r.status,stdout:r.stdout,stderr:r.stderr};
    },
    async downloadFile(_s: ComputeSession, source: string, target: string) {
      expect(source.startsWith(posix(remote)+'/')).toBe(true);
      fs.copyFileSync(path.join(remote,source.slice(posix(remote).length+1)),target);
    },
  } as ComputeProvider;
  const deliver = async (key: string, drive = false) => executeDeliveryTransaction({
    ctx,run,provider,session:{id:'mock', reused:true} as ComputeSession,ctrl:{runId:run.id,cancelled:false,stopSessionRequested:false,abort:new AbortController()},
    localOutputRoot:root,localOutputDir:path.join(root,key),remoteOutputDir:posix(output),remoteRunDir:posix(remote),
    engineRef:'test',useDrive:drive,driveOutputDir:drive?posix(path.join(root,'backup')):undefined,requireCompleteDelivery:true,
  });
  try {
    const result = await deliver('local', true);
    expect(result.ok,result.failureReason).toBe(true);
    expect(result.driveReadbackVerified).toBe(true);
    for (const dest of ['local','backup']) {
      expect(fs.readFileSync(path.join(root,dest,prefix,configPath))).toEqual(config);
      expect(fs.readFileSync(path.join(root,dest,prefix,'adapter_manifest.json'))).toEqual(manifest);
      expect(fs.existsSync(path.join(root,dest,prefix,'unrelated.json'))).toBe(false);
    }
    fs.writeFileSync(path.join(folder,configPath),'{}');
    expect((await deliver('tampered')).ok).toBe(false);
    expect(fs.existsSync(path.join(root,'tampered'))).toBe(false);
    fs.unlinkSync(path.join(folder,configPath));
    expect((await deliver('missing')).ok).toBe(false);
    expect(emit).toHaveBeenCalledTimes(1);
  } finally {
    if (path.dirname(fs.realpathSync.native(root))===fs.realpathSync.native(os.tmpdir()) && path.basename(root).startsWith('sx-export-')) {
      fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
    }
  }
},120000);
