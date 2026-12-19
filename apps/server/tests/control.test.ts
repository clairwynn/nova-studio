import { describe, expect, it } from 'vitest';
import { checkExternalControlPermission } from '../src/controlApi.js';

describe('External CLI / MCP two-stage permission gate', () => {
  const token = 'test-secret-token-123';

  it('rejects missing or invalid Bearer token with 401', () => {
    const res = checkExternalControlPermission({
      expectedToken: token,
      authHeader: undefined,
      controlEnabled: true,
      changesEnabled: true,
      mutating: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(401);
  });

  it('blocks read requests with 403 when externalControlEnabled is false', () => {
    const res = checkExternalControlPermission({
      expectedToken: token,
      authHeader: `Bearer ${token}`,
      controlEnabled: false,
      changesEnabled: true,
      mutating: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(403);
      expect(res.code).toBe('control_not_allowed');
    }
  });

  it('allows read but blocks mutating requests when only read-only toggle is enabled', () => {
    const readRes = checkExternalControlPermission({
      expectedToken: token,
      authHeader: `Bearer ${token}`,
      controlEnabled: true,
      changesEnabled: false,
      mutating: false,
    });
    expect(readRes.ok).toBe(true);

    const writeRes = checkExternalControlPermission({
      expectedToken: token,
      authHeader: `Bearer ${token}`,
      controlEnabled: true,
      changesEnabled: false,
      mutating: true,
    });
    expect(writeRes.ok).toBe(false);
    if (!writeRes.ok) {
      expect(writeRes.status).toBe(403);
      expect(writeRes.code).toBe('changes_not_allowed');
    }
  });

  it('allows mutating requests only when both toggles and Bearer token pass', () => {
    const res = checkExternalControlPermission({
      expectedToken: token,
      authHeader: `Bearer ${token}`,
      controlEnabled: true,
      changesEnabled: true,
      mutating: true,
    });
    expect(res.ok).toBe(true);
  });
});
