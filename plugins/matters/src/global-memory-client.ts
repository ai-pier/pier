import type {
  GlobalMemoryAudience,
  GlobalMemoryEntry,
  GlobalMemoryWorkspaceView,
  UpsertGlobalMemoryInput,
} from './global-memory-model.ts';

interface JsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

/** HTTP client for `@ai-pier/plugin-matters` Workspace Global Shared Memory endpoints. */
export class GlobalMemoryClient {
  private readonly api: JsonClient;

  constructor(api: JsonClient) {
    this.api = api;
  }

  list(
    filter: {
      includeDeleted?: boolean;
      audience?: GlobalMemoryAudience;
      signal?: AbortSignal;
    } = {},
  ): Promise<GlobalMemoryWorkspaceView> {
    const params = new URLSearchParams();
    if (filter.includeDeleted) params.set('includeDeleted', '1');
    if (filter.audience) params.set('audience', filter.audience);
    const qs = params.toString();
    return this.api.requestJson<GlobalMemoryWorkspaceView>(
      `/api/plugins/matters/global-memory${qs ? `?${qs}` : ''}`,
      { signal: filter.signal },
    );
  }

  get(
    key: string,
    options: { includeDeleted?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ entry: GlobalMemoryEntry; latestRevision: number }> {
    const qs = options.includeDeleted ? '?includeDeleted=1' : '';
    return this.api.requestJson<{ entry: GlobalMemoryEntry; latestRevision: number }>(
      `/api/plugins/matters/global-memory/${encodeURIComponent(key)}${qs}`,
      { signal: options.signal },
    );
  }

  upsert(
    key: string,
    input: Omit<UpsertGlobalMemoryInput, 'key'> & { notifyRunning?: boolean },
    options: { signal?: AbortSignal } = {},
  ): Promise<{ entry: GlobalMemoryEntry; latestRevision: number; notifiedSessions: string[] }> {
    return this.api.requestJson<{
      entry: GlobalMemoryEntry;
      latestRevision: number;
      notifiedSessions: string[];
    }>(`/api/plugins/matters/global-memory/${encodeURIComponent(key)}`, {
      signal: options.signal,
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  remove(
    key: string,
    options: { notifyRunning?: boolean; signal?: AbortSignal } = {},
  ): Promise<{
    deleted: true;
    key: string;
    entry: GlobalMemoryEntry;
    latestRevision: number;
    notifiedSessions: string[];
  }> {
    const qs = options.notifyRunning ? '?notifyRunning=1' : '';
    return this.api.requestJson<{
      deleted: true;
      key: string;
      entry: GlobalMemoryEntry;
      latestRevision: number;
      notifiedSessions: string[];
    }>(`/api/plugins/matters/global-memory/${encodeURIComponent(key)}${qs}`, {
      signal: options.signal,
      method: 'DELETE',
    });
  }
}
