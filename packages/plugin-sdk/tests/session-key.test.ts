import { describe, expect, it } from 'vitest';
import { computeSessionKey } from '../src/index.js';

describe('computeSessionKey', () => {
  it('uses endpoint first, even if two workloads describe it with different local aliases', () => {
    const training = { providerId: ' p ', endpoint: ' e ', id: '1', accountId: 'local-a' };
    const comfy = { providerId: 'p', endpoint: 'e', id: '2', accountId: 'local-b' };
    expect(computeSessionKey(training)).toEqual(computeSessionKey(comfy));
    expect(computeSessionKey(training)).toEqual(JSON.stringify(['p', 'e']));
    expect(computeSessionKey({ providerId: 'p', endpoint: ' ', id: ' e ' })).toBe(computeSessionKey(comfy));
  });

  it('separates providers and rejects incomplete identities', () => {
    expect(computeSessionKey({ providerId: 'a:b', id: 'c' })).not.toBe(computeSessionKey({ providerId: 'a', id: 'b:c' }));
    expect(() => computeSessionKey({ providerId: ' ', id: 'x' })).toThrow();
    expect(() => computeSessionKey({ providerId: 'p', endpoint: '', id: ' ' })).toThrow();
  });
});
