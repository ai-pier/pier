import type {
  CallExternalCoordinatorInput,
  CallExternalCoordinatorResult,
  CreateExternalCoordinatorInput,
  DirectoryCallAudit,
  ExternalCoordinatorEntry,
  ListDirectoryCallsFilter,
  ListExternalCoordinatorsFilter,
  UpdateExternalCoordinatorInput,
} from './directory-model.ts';

interface JsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

/** HTTP client for the `@ai-pier/plugin-matters` External Coordinator Directory endpoints. */
export class ExternalDirectoryClient {
  private readonly api: JsonClient;

  constructor(api: JsonClient) {
    this.api = api;
  }

  async list(
    filter: ListExternalCoordinatorsFilter & { signal?: AbortSignal } = {},
  ): Promise<ExternalCoordinatorEntry[]> {
    const params = new URLSearchParams();
    if (filter.q?.trim()) params.set('q', filter.q.trim());
    if (filter.enabledOnly) params.set('enabledOnly', 'true');
    const res = await this.api.requestJson<{ entries: ExternalCoordinatorEntry[] }>(
      '/api/plugins/matters/directory' + (params.size ? '?' + params : ''),
      { signal: filter.signal },
    );
    return res.entries;
  }

  register(
    input: CreateExternalCoordinatorInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ExternalCoordinatorEntry> {
    return this.api.requestJson<ExternalCoordinatorEntry>('/api/plugins/matters/directory', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  update(
    id: string,
    patch: UpdateExternalCoordinatorInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<ExternalCoordinatorEntry> {
    return this.api.requestJson<ExternalCoordinatorEntry>(
      '/api/plugins/matters/directory/' + encodeURIComponent(id),
      {
        signal: options.signal,
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
    );
  }

  remove(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: boolean; id: string }> {
    return this.api.requestJson<{ deleted: boolean; id: string }>(
      '/api/plugins/matters/directory/' + encodeURIComponent(id),
      { signal: options.signal, method: 'DELETE' },
    );
  }

  call(
    id: string,
    input: CallExternalCoordinatorInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<CallExternalCoordinatorResult> {
    return this.api.requestJson<CallExternalCoordinatorResult>(
      '/api/plugins/matters/directory/' + encodeURIComponent(id) + '/call',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }

  async listCalls(
    filter: ListDirectoryCallsFilter & { signal?: AbortSignal } = {},
  ): Promise<DirectoryCallAudit[]> {
    const params = new URLSearchParams();
    if (filter.directoryId?.trim()) params.set('directoryId', filter.directoryId.trim());
    if (filter.limit !== undefined) params.set('limit', String(filter.limit));
    const res = await this.api.requestJson<{ calls: DirectoryCallAudit[] }>(
      '/api/plugins/matters/directory/calls' + (params.size ? '?' + params : ''),
      { signal: filter.signal },
    );
    return res.calls;
  }
}
