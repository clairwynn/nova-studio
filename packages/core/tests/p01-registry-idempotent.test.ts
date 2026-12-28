import { describe, expect, it } from 'vitest';
import type { StorageCloudProvider, WorkflowAutomationPort } from '@stelaxis/plugin-sdk';
import { CoreCapabilityRegistry } from '../src/index.js';

function createStorageProvider(id: string, displayName: string): StorageCloudProvider {
  return {
    id,
    displayName,
    async ensureAssetsOnSession() {
      return { ok: true, resolvedPaths: {}, cacheHits: 0, downloadedBytes: 0, elapsedMs: 1 };
    },
    async listCachedModels() {
      return [];
    },
    async evictCacheEntry() {
      return false;
    },
    async archiveArtifacts() {
      return { ok: true, destinations: [] };
    },
    async checkSourceAccess() {
      return { ok: true, detail: displayName };
    },
  };
}

function createWorkflowPort(id: string): WorkflowAutomationPort {
  return {
    id,
    async enqueue() {
      return { queueId: `${id}-q1` };
    },
    async listQueue() {
      return [];
    },
  };
}

describe('CoreCapabilityRegistry v2 slot disposable idempotency & isolation', () => {
  it('keeps storage provider registered when stale disposable is invoked after same-instance re-registration', () => {
    const registry = new CoreCapabilityRegistry();
    const provider = createStorageProvider('ext.idem-storage', 'Idempotent Storage');

    const d1 = registry.registerStorageProvider(provider);
    expect(registry.getStorageProvider(provider.id)).toBe(provider);
    expect(registry.getStorageProvider()).toBe(provider);
    expect(registry.listStorageProviders()).toEqual([provider]);

    d1.dispose();
    expect(registry.getStorageProvider(provider.id)).toBeNull();
    expect(registry.getStorageProvider()).toBeNull();
    expect(registry.listStorageProviders()).toEqual([]);

    const d2 = registry.registerStorageProvider(provider);
    expect(registry.getStorageProvider(provider.id)).toBe(provider);
    expect(registry.listStorageProviders()).toHaveLength(1);

    // Calling stale d1.dispose() twice must not remove the new registration of the same instance
    d1.dispose();
    d1.dispose();
    expect(registry.getStorageProvider(provider.id)).toBe(provider);
    expect(registry.getStorageProvider()).toBe(provider);
    expect(registry.listStorageProviders()).toHaveLength(1);
    expect(registry.listStorageProviders()[0]).toBe(provider);

    d2.dispose();
    expect(registry.getStorageProvider(provider.id)).toBeNull();
    expect(registry.getStorageProvider()).toBeNull();
    expect(registry.listStorageProviders()).toEqual([]);

    // Repeated dispose on d2 is a safe no-op
    expect(() => d2.dispose()).not.toThrow();
    expect(registry.listStorageProviders()).toEqual([]);

    // Third cycle verifies both older handles remain inert
    const d3 = registry.registerStorageProvider(provider);
    d1.dispose();
    d2.dispose();
    expect(registry.getStorageProvider(provider.id)).toBe(provider);
    expect(registry.listStorageProviders()).toHaveLength(1);
    d3.dispose();
    expect(registry.getStorageProvider(provider.id)).toBeNull();
    expect(registry.listStorageProviders()).toEqual([]);
  });

  it('keeps workflow port registered when stale disposable is invoked after same-instance re-registration', () => {
    const registry = new CoreCapabilityRegistry();
    const port = createWorkflowPort('ext.idem-workflow');

    const d1 = registry.registerWorkflowPort(port);
    expect(registry.getWorkflowPort(port.id)).toBe(port);
    expect(registry.getWorkflowPort()).toBe(port);
    expect(registry.listWorkflowPorts()).toEqual([port]);

    d1.dispose();
    expect(registry.getWorkflowPort(port.id)).toBeNull();
    expect(registry.getWorkflowPort()).toBeNull();
    expect(registry.listWorkflowPorts()).toEqual([]);

    const d2 = registry.registerWorkflowPort(port);
    expect(registry.getWorkflowPort(port.id)).toBe(port);
    expect(registry.listWorkflowPorts()).toHaveLength(1);

    // Calling stale d1.dispose() twice must not remove the new registration of the same instance
    d1.dispose();
    d1.dispose();
    expect(registry.getWorkflowPort(port.id)).toBe(port);
    expect(registry.getWorkflowPort()).toBe(port);
    expect(registry.listWorkflowPorts()).toHaveLength(1);
    expect(registry.listWorkflowPorts()[0]).toBe(port);

    d2.dispose();
    expect(registry.getWorkflowPort(port.id)).toBeNull();
    expect(registry.getWorkflowPort()).toBeNull();
    expect(registry.listWorkflowPorts()).toEqual([]);

    // Repeated dispose on d2 is a safe no-op
    expect(() => d2.dispose()).not.toThrow();
    expect(registry.listWorkflowPorts()).toEqual([]);

    // Third cycle verifies both older handles remain inert
    const d3 = registry.registerWorkflowPort(port);
    d1.dispose();
    d2.dispose();
    expect(registry.getWorkflowPort(port.id)).toBe(port);
    expect(registry.listWorkflowPorts()).toHaveLength(1);
    d3.dispose();
    expect(registry.getWorkflowPort(port.id)).toBeNull();
    expect(registry.listWorkflowPorts()).toEqual([]);
  });

  it('isolates storage and workflow slots sharing the same ID', () => {
    const registry = new CoreCapabilityRegistry();
    const sharedId = 'ext.shared-capability';
    const storage = createStorageProvider(sharedId, 'Shared Storage');
    const workflow = createWorkflowPort(sharedId);

    const dStorage = registry.registerStorageProvider(storage);
    const dWorkflow = registry.registerWorkflowPort(workflow);

    expect(registry.getStorageProvider(sharedId)).toBe(storage);
    expect(registry.getWorkflowPort(sharedId)).toBe(workflow);
    expect(registry.listStorageProviders()).toHaveLength(1);
    expect(registry.listWorkflowPorts()).toHaveLength(1);

    dStorage.dispose();
    expect(registry.getStorageProvider(sharedId)).toBeNull();
    expect(registry.listStorageProviders()).toEqual([]);
    expect(registry.getWorkflowPort(sharedId)).toBe(workflow);
    expect(registry.listWorkflowPorts()).toEqual([workflow]);

    const dStorage2 = registry.registerStorageProvider(storage);
    dWorkflow.dispose();
    expect(registry.getWorkflowPort(sharedId)).toBeNull();
    expect(registry.listWorkflowPorts()).toEqual([]);
    expect(registry.getStorageProvider(sharedId)).toBe(storage);
    expect(registry.listStorageProviders()).toEqual([storage]);

    dStorage2.dispose();
    expect(registry.listStorageProviders()).toEqual([]);
  });

  it('rejects duplicate ID registration for both storage and workflow slots until disposed', () => {
    const registry = new CoreCapabilityRegistry();

    const st1 = createStorageProvider('ext.dup-storage', 'Storage 1');
    const st2 = createStorageProvider('ext.dup-storage', 'Storage 2');
    const dSt1 = registry.registerStorageProvider(st1);
    expect(() => registry.registerStorageProvider(st1)).toThrow(/已被其他活跃插件占用/);
    expect(() => registry.registerStorageProvider(st2)).toThrow(/已被其他活跃插件占用/);
    expect(registry.getStorageProvider('ext.dup-storage')).toBe(st1);
    expect(registry.listStorageProviders()).toHaveLength(1);

    dSt1.dispose();
    const dSt2 = registry.registerStorageProvider(st2);
    dSt1.dispose();
    expect(registry.getStorageProvider('ext.dup-storage')).toBe(st2);
    dSt2.dispose();
    expect(registry.listStorageProviders()).toEqual([]);

    const wf1 = createWorkflowPort('ext.dup-workflow');
    const wf2 = createWorkflowPort('ext.dup-workflow');
    const dWf1 = registry.registerWorkflowPort(wf1);
    expect(() => registry.registerWorkflowPort(wf1)).toThrow(/已被其他活跃插件占用/);
    expect(() => registry.registerWorkflowPort(wf2)).toThrow(/已被其他活跃插件占用/);
    expect(registry.getWorkflowPort('ext.dup-workflow')).toBe(wf1);
    expect(registry.listWorkflowPorts()).toHaveLength(1);

    dWf1.dispose();
    const dWf2 = registry.registerWorkflowPort(wf2);
    dWf1.dispose();
    expect(registry.getWorkflowPort('ext.dup-workflow')).toBe(wf2);
    dWf2.dispose();
    expect(registry.listWorkflowPorts()).toEqual([]);
  });
});
