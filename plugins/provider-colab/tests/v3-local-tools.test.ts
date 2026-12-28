import { expect, it, vi } from 'vitest';
import { inspectLocalTools, parseLocalTools } from '../src/localTools.js';

it('separates unavailable, missing and executable tools without reflecting shell output', () => {
  expect(parseLocalTools('profile\nSTELAXIS_LOCAL_TOOLS:2:1')).toEqual({wsl2:true,colabCli:true});
  expect(parseLocalTools('STELAXIS_LOCAL_TOOLS:2:0')).toEqual({wsl2:true,colabCli:false});
  expect(parseLocalTools('STELAXIS_LOCAL_TOOLS:1:1')).toEqual({wsl2:false,colabCli:null});
  expect(parseLocalTools('prefix STELAXIS_LOCAL_TOOLS:2:1')).toEqual({wsl2:null,colabCli:null});
  expect(parseLocalTools('STELAXIS_LOCAL_TOOLS:2:1\nprivate output')).toEqual({wsl2:null,colabCli:null});
});

it('leaves the result unknown when local tool detection is explicitly disabled', async () => {
  vi.stubEnv('STELAXIS_SKIP_TOOL_PROBE', '1');
  try {
    const settings = { get: () => { throw new Error('must not read the selected distribution'); } };
    const result = await inspectLocalTools(settings,new AbortController().signal);
    expect(result).toEqual({wsl2:null,colabCli:null});
  } finally { vi.unstubAllEnvs(); }
});
