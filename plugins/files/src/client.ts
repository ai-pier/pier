import type {
  FileSearchMode,
  FilesContextResponse,
  FilesReadResponse,
  FilesSearchResponse,
  FilesStatResponse,
  FilesTargetQuery,
  FilesTreeResponse,
  FilesWriteInput,
  FilesWriteResponse,
} from './model.ts';

export interface FilesJsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

function appendTargetParams(params: URLSearchParams, target: FilesTargetQuery): void {
  if (target.sessionId) params.set('sessionId', target.sessionId);
  if (target.deviceId) params.set('deviceId', target.deviceId);
  if (target.root) params.set('root', target.root);
}

export class FilesClient {
  private readonly api: FilesJsonClient;

  constructor(api: FilesJsonClient) {
    this.api = api;
  }

  context(
    target: FilesTargetQuery,
    options: { signal?: AbortSignal } = {},
  ): Promise<FilesContextResponse> {
    const params = new URLSearchParams();
    appendTargetParams(params, target);
    return this.api.requestJson<FilesContextResponse>(
      `/api/plugins/files/context?${params.toString()}`,
      { signal: options.signal },
    );
  }

  tree(
    target: FilesTargetQuery & { path?: string; depth?: number; maxEntries?: number },
    options: { signal?: AbortSignal } = {},
  ): Promise<FilesTreeResponse> {
    const params = new URLSearchParams();
    appendTargetParams(params, target);
    if (target.path !== undefined && target.path !== '') params.set('path', target.path);
    if (target.depth !== undefined) params.set('depth', String(target.depth));
    if (target.maxEntries !== undefined) params.set('maxEntries', String(target.maxEntries));
    return this.api.requestJson<FilesTreeResponse>(`/api/plugins/files/tree?${params.toString()}`, {
      signal: options.signal,
    });
  }

  stat(
    target: FilesTargetQuery & { path: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<FilesStatResponse> {
    const params = new URLSearchParams();
    appendTargetParams(params, target);
    params.set('path', target.path);
    return this.api.requestJson<FilesStatResponse>(`/api/plugins/files/stat?${params.toString()}`, {
      signal: options.signal,
    });
  }

  read(
    target: FilesTargetQuery & { path: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<FilesReadResponse> {
    const params = new URLSearchParams();
    appendTargetParams(params, target);
    params.set('path', target.path);
    return this.api.requestJson<FilesReadResponse>(`/api/plugins/files/read?${params.toString()}`, {
      signal: options.signal,
    });
  }

  write(
    input: FilesWriteInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<FilesWriteResponse> {
    return this.api.requestJson<FilesWriteResponse>('/api/plugins/files/write', {
      signal: options.signal,
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  search(
    target: FilesTargetQuery & {
      query: string;
      mode?: FileSearchMode;
      limit?: number;
      path?: string;
    },
    options: { signal?: AbortSignal } = {},
  ): Promise<FilesSearchResponse> {
    const params = new URLSearchParams();
    appendTargetParams(params, target);
    params.set('query', target.query);
    if (target.mode) params.set('mode', target.mode);
    if (target.limit !== undefined) params.set('limit', String(target.limit));
    if (target.path !== undefined && target.path !== '') params.set('path', target.path);
    return this.api.requestJson<FilesSearchResponse>(
      `/api/plugins/files/search?${params.toString()}`,
      { signal: options.signal },
    );
  }
}
