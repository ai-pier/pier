import type {
  UsageChannelsResponse,
  UsageExportQuery,
  UsageRescanResult,
  UsageSessionResponse,
  UsageSummaryQuery,
  UsageSummaryResponse,
  UsageTimeseriesQuery,
  UsageTimeseriesResponse,
} from './model.ts';

export interface UsageJsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

function appendFilterParams(
  params: URLSearchParams,
  query: UsageSummaryQuery | UsageTimeseriesQuery,
) {
  if (query.range) params.set('range', query.range);
  if (query.since) params.set('since', query.since);
  if (query.until) params.set('until', query.until);
  if (query.tz) params.set('tz', query.tz);
  if (query.channel) params.set('channel', query.channel);
  if (query.runtime) params.set('runtime', query.runtime);
  if (query.model) params.set('model', query.model);
  if (query.device) params.set('device', query.device);
  if (query.project) params.set('project', query.project);
  if (query.sessionId) params.set('sessionId', query.sessionId);
  if (query.includeSubagents === false) params.set('includeSubagents', '0');
  if (query.accuracy && query.accuracy !== 'all') params.set('accuracy', query.accuracy);
  if (query.scope) params.set('scope', query.scope);
}

export function buildUsageSummaryPath(query: UsageSummaryQuery = {}): string {
  const params = new URLSearchParams();
  appendFilterParams(params, query);
  if (query.groupBy) params.set('groupBy', query.groupBy);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  return '/api/plugins/usage/summary' + (params.size ? '?' + params : '');
}

export function buildUsageTimeseriesPath(query: UsageTimeseriesQuery = {}): string {
  const params = new URLSearchParams();
  appendFilterParams(params, query);
  if (query.granularity) params.set('granularity', query.granularity);
  if (query.splitBy) params.set('splitBy', query.splitBy);
  if (query.includeHeatmap === false) params.set('includeHeatmap', '0');
  return '/api/plugins/usage/timeseries' + (params.size ? '?' + params : '');
}

export function buildUsageSessionPath(
  sessionId: string,
  options: { includeSubagents?: boolean; limit?: number } = {},
): string {
  const params = new URLSearchParams();
  if (options.includeSubagents === false) params.set('includeSubagents', '0');
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  return (
    '/api/plugins/usage/sessions/' +
    encodeURIComponent(sessionId) +
    (params.size ? '?' + params : '')
  );
}

export function buildUsageExportPath(query: UsageExportQuery = {}): string {
  const params = new URLSearchParams();
  appendFilterParams(params, query);
  if (query.groupBy) params.set('groupBy', query.groupBy);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.format) params.set('format', query.format);
  if (query.view) params.set('view', query.view);
  return '/api/plugins/usage/export' + (params.size ? '?' + params : '');
}

export class UsageClient {
  private readonly api: UsageJsonClient;

  constructor(api: UsageJsonClient) {
    this.api = api;
  }

  summary(
    query: UsageSummaryQuery = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<UsageSummaryResponse> {
    return this.api.requestJson<UsageSummaryResponse>(buildUsageSummaryPath(query), {
      signal: options.signal,
    });
  }

  timeseries(
    query: UsageTimeseriesQuery = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<UsageTimeseriesResponse> {
    return this.api.requestJson<UsageTimeseriesResponse>(buildUsageTimeseriesPath(query), {
      signal: options.signal,
    });
  }

  session(
    sessionId: string,
    options: { includeSubagents?: boolean; limit?: number; signal?: AbortSignal } = {},
  ): Promise<UsageSessionResponse> {
    return this.api.requestJson<UsageSessionResponse>(buildUsageSessionPath(sessionId, options), {
      signal: options.signal,
    });
  }

  channels(options: { signal?: AbortSignal } = {}): Promise<UsageChannelsResponse> {
    return this.api.requestJson<UsageChannelsResponse>('/api/plugins/usage/channels', {
      signal: options.signal,
    });
  }

  exportJson(
    query: Omit<UsageExportQuery, 'format'> = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<unknown> {
    return this.api.requestJson<unknown>(buildUsageExportPath({ ...query, format: 'json' }), {
      signal: options.signal,
    });
  }

  rescan(opts: { full?: boolean; signal?: AbortSignal } = {}): Promise<UsageRescanResult> {
    return this.api.requestJson<UsageRescanResult>('/api/plugins/usage/rescan', {
      signal: opts.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full: Boolean(opts.full) }),
    });
  }
}
