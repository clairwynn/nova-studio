import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parseTrainConfig } from '../../src/config/index.js';
import { ExecutionApprovals, executionReview } from '../../src/hooks/hookRunner.js';

function script(steps: number, entry = 'first.py') {
  return parseTrainConfig({mode:'script', steps, datasets:[{id:'fixture'}], scriptMode:{
    launchCommand:'python "$TRAIN_ENTRYPOINT"', env:{TRAIN_ENTRYPOINT:entry},
    configFile:{filename:'fixture.toml',format:'toml',content:'rank=4'},
  }});
}

it('persists a reviewed executable across instances and revokes it for existing and future readers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'stelaxis-execution-approval-'));
  const first = new ExecutionApprovals(root);
  let next: ExecutionApprovals | undefined;
  try {
    const config = script(10);
    const review = executionReview(config);
    first.confirm(config, review.sha256);
    next = new ExecutionApprovals(root);
    expect(next.list()).toEqual([{sha256: review.sha256, scope:'script',name:'自定义训练脚本',createdAt:expect.any(String)}]);
    expect(next.list()[0]).not.toHaveProperty('config');
    expect(() => next?.check(script(11))).not.toThrow();
    expect(() => next?.check(script(11,'other.py'))).toThrow('尚未确认');
    if (config.mode !== 'script') throw new Error('expected script config');
    const declared = {...config,scriptMode:{...config.scriptMode,artifactExtensions:['.gguf','.lora']}};
    expect(() => next?.check(declared)).toThrow('尚未确认');
    for(const ext of ['.exe','.lnk','.ps1','.json','.png','../model']) {
      expect(()=>parseTrainConfig({...config,scriptMode:{...config.scriptMode,artifactExtensions:[ext]}})).toThrow();
    }
    expect(next.revoke(review.sha256)).toBe(true);
    expect(() => first.check(config)).toThrow('尚未确认');
    first.close();
    next.close();
    next = new ExecutionApprovals(root);
    expect(next.list()).toEqual([]);
  } finally {
    next?.close();
    first.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
});
