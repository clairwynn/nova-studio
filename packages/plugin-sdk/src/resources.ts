/** Reserved for interactive cloud services. This release registers no such plugin. */
export type ReservedWorkspacePluginId = 'stelaxis.workload-workspace';

export interface ResourceReference {
  resourceType: 'dataset' | 'model_source' | 'model_pack' | 'artifact' | 'checkpoint';
  resourceId: string;
  refLabel: string;
}

export type ResourceRefProvider = () => ResourceReference[] | Promise<ResourceReference[]>;

export interface SessionLockOwner {
  readonly ownerRunId: string;
  readonly label: string;
}

export interface ComfyInstance {
  instanceId: string;
  runId: string;
  sessionName: string;
  localUrl: string;
  hardware: string;
}

export interface ComfyInstallRequest {
  kind: 'lora' | 'model' | 'vae' | 'text_encoder' | 'controlnet' | 'node';
  expectedSha256?:string;
  sourceIdentity?:string;
  localPath?: string;
  sourceId?: string;
  repoUrl?: string;
  targetSubdir?: string;
  onConflict: 'skip' | 'rename';
}

export interface ComfyInstallResult {
  ok: boolean;
  installedPath?: string;
  refresh?: boolean;
  conflict?: boolean;
  error?: string;
}

export interface ComfyWorkloadPort {
  readonly id: string;
  listActiveInstances(): Promise<ComfyInstance[]>;
  hotInstallAsset(instanceId: string, req: ComfyInstallRequest): Promise<ComfyInstallResult>;
}
