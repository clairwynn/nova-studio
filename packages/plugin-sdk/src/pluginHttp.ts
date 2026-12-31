/** Host-managed, read-only binary input. Available only until the route handler returns. */
export interface PluginUpload {
  readonly size: number;
  readonly sha256: string;
  /** Exact positioned read. Maximum request size is 128 KiB. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface PluginHttpRequest {
  method: string;
  path: string;
  query: Record<string, string | undefined>;
  params: Record<string, string>;
  body: unknown;
  readonly upload?: PluginUpload;
  headers: Record<string, string | undefined>;
  rawRequest?: unknown;
  rawReply?: unknown;
  signal: AbortSignal;
}

export interface PluginHttpResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  handled?: boolean;
}

export interface PluginRouteDefinition {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  /** Legacy Buffer opt-in for binary payloads above 4 MiB. */
  rawBody?: boolean;
  /** Accept up to 512 MiB via req.upload, with no in-memory body or exposed path. */
  binaryUpload?: 'staged';
  handler: (req: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse;
}
