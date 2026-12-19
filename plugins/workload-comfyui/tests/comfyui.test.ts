import { describe, expect, it } from 'vitest';
import { buildRemoteLoraPath, validateForwardPort, validateGitRef } from '../src/helpers.js';

describe('workload-comfyui invariants', () => {
  it('blocks reserved Colab port 8080 and out-of-range ports', () => {
    expect(validateForwardPort(8080).ok).toBe(false);
    expect(validateForwardPort(80).ok).toBe(false);
    expect(validateForwardPort(70000).ok).toBe(false);
    expect(validateForwardPort(8188).ok).toBe(true);
  });

  it('preserves job subfolder hierarchy and rejects traversal/option-injection LoRA paths', () => {
    const a = buildRemoteLoraPath('anima_job_a/step_1000.safetensors');
    const b = buildRemoteLoraPath('moss_job_b\\step_1000.safetensors');
    expect(a).toBe('/content/ComfyUI/models/loras/nova/anima_job_a/step_1000.safetensors');
    expect(b).toBe('/content/ComfyUI/models/loras/nova/moss_job_b/step_1000.safetensors');
    expect(a).not.toBe(b);

    expect(() => buildRemoteLoraPath('../escape.safetensors')).toThrow();
    expect(() => buildRemoteLoraPath('/etc/passwd')).toThrow();
    expect(() => buildRemoteLoraPath('-evil/model.safetensors')).toThrow();
    expect(() => buildRemoteLoraPath('a\0b.safetensors')).toThrow();
  });

  it('validates ComfyUI Git refs against flag injection and traversal', () => {
    expect(validateGitRef('master')).toBe('master');
    expect(validateGitRef('v0.3.10')).toBe('v0.3.10');
    expect(() => validateGitRef('--upload-pack=id')).toThrow();
    expect(() => validateGitRef('main..HEAD')).toThrow();
    expect(() => validateGitRef('bad.lock')).toThrow();
  });
});
