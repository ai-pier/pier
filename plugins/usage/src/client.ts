import type {
  UsageBreakdownResponse,
  UsageChannelsResponse,
  UsageDevicesResponse,
  UsageExportQuery,
  UsageRescanResult,
  UsageSessionResponse,
  UsageSessionsQuery,
  UsageSessionsResponse,
  UsageSummaryQuery,
  UsageSummaryResponse,
  UsageTimeseriesQuery,
  UsageTimeseriesResponse,
} from './model.ts';
import type { UsageObservabilityQuery, UsageObservabilityResponse } from './observability-model.ts';

export type {
  UsageObservabilityChannelAggregateRow,
  UsageObservabilityChannelRow,
  UsageObservabilityComparison,
  UsageObservabilityComparisonBasis,
  UsageObservabilityFlag,
  UsageObservabilityQuery,
  UsageObservabilityResponse,
  UsageObservabilityStatus,
  UsageObservabilityWeekBucket,
  UsageObservabilityWindowMeta,
} from './observability-model.ts';

export interface UsageJsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

function appendFilterParams(
  params: URLSearchParams,
  query: UsageSummaryQuery | UsageTimeseriesQuery | UsageSessionsQuery,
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
  if (query.refresh === true) params.set('refresh', '1');
}

export function buildUsageSummaryPath(query: UsageSummaryQuery = {}): string {
  const params = new URLSearchParams();
  appendFilterParams(params, query);
  if (query.groupBy) params.set('groupBy', query.groupBy);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  return '/api/plugins/usage/summary' + (params.size ? '?' + params : '');
}

export function buildUsageBreakdownPath(query: UsageSummaryQuery = {}): string {
  const params = new URLSearchParams();
  appendFilterParams(params, query);
  if (query.groupBy) params.set('groupBy', query.groupBy);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  return '/api/plugins/usage/breakdown' + (params.size ? '?' + params : '');
}

export function buildUsageTimeseriesPath(query: UsageTimeseriesQuery = {}): string {
  const params = new URLSearchParams();
  appendFilterParams(params, query);
  if (query.granularity) params.set('granularity', query.granularity);
  if (query.splitBy) params.set('splitBy', query.splitBy);
  if (query.includeHeatmap === false) params.set('includeHeatmap', '0');
  return '/api/plugins/usage/timeseries' + (params.size ? '?' + params : '');
}

export function buildUsageSessionsPath(query: UsageSessionsQuery = {}): string {
  const params = new URLSearchParams();
  appendFilterParams(params, query);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  return '/api/plugins/usage/sessions' + (params.size ? '?' + params : '');
}

export function buildUsageSessionPath(
  sessionId: string,
  options: { includeSubagents?: boolean; limit?: number; device?: string; refresh?: boolean } = {},
): string {
  const params = new URLSearchParams();
  if (options.includeSubagents === false) params.set('includeSubagents', '0');
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.device) params.set('device', options.device);
  if (options.refresh === true) params.set('refresh', '1');
  return (
    '/api/plugins/usage/sessions/' +
    encodeURIComponent(sessionId) +
    (params.size ? '?' + params : '')
  );
}

export function buildUsageChannelsPath(
  options: { device?: string; scope?: string; refresh?: boolean } = {},
): string {
  const params = new URLSearchParams();
  if (options.device) params.set('device', options.device);
  if (options.scope) params.set('scope', options.scope);
  if (options.refresh === true) params.set('refresh', '1');
  return '/api/plugins/usage/channels' + (params.size ? '?' + params : '');
}

export function buildUsageDevicesPath(options: { scope?: string; refresh?: boolean } = {}): string {
  const params = new URLSearchParams();
  if (options.scope) params.set('scope', options.scope);
  if (options.refresh === true) params.set('refresh', '1');
  return '/api/plugins/usage/devices' + (params.size ? '?' + params : '');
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

export function buildUsageObservabilityPath(query: UsageObservabilityQuery = {}): string {
  const params = new URLSearchParams();
  if (query.weeks !== undefined) params.set('weeks', String(query.weeks));
  if (query.tz) params.set('tz', query.tz);
  if (query.device) params.set('device', query.device);
  if (query.runtime) params.set('runtime', query.runtime);
  if (query.channel) params.set('channel', query.channel);
  if (query.model) params.set('model', query.model);
  if (query.project) params.set('project', query.project);
  if (query.includeSubagents === false) params.set('includeSubagents', '0');
  if (query.accuracy && query.accuracy !== 'all') params.set('accuracy', query.accuracy);
  if (query.scope) params.set('scope', query.scope);
  if (query.refresh === true) params.set('refresh', '1');
  return '/api/plugins/usage/observability' + (params.size ? '?' + params : '');
}

export class UsageClient {
  private readonly api: UsageJsonClient;

  constructor(api: UsageJsonClient) {
    this.api = api;
  }

  /** Reuse the same authenticated transport for independent plugin resources. */
  requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    return this.api.requestJson<T>(path, init);
  }

  summary(
    query: UsageSummaryQuery = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<UsageSummaryResponse> {
    return this.api.requestJson<UsageSummaryResponse>(buildUsageSummaryPath(query), {
      signal: options.signal,
    });
  }

  breakdown(
    query: UsageSummaryQuery = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<UsageBreakdownResponse> {
    return this.api.requestJson<UsageBreakdownResponse>(buildUsageBreakdownPath(query), {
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

  observability(
    query: UsageObservabilityQuery = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<UsageObservabilityResponse> {
    return this.api.requestJson<UsageObservabilityResponse>(buildUsageObservabilityPath(query), {
      signal: options.signal,
    });
  }

  sessions(
    query: UsageSessionsQuery = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<UsageSessionsResponse> {
    return this.api.requestJson<UsageSessionsResponse>(buildUsageSessionsPath(query), {
      signal: options.signal,
    });
  }

  session(
    sessionId: string,
    options: {
      includeSubagents?: boolean;
      limit?: number;
      device?: string;
      refresh?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<UsageSessionResponse> {
    return this.api.requestJson<UsageSessionResponse>(buildUsageSessionPath(sessionId, options), {
      signal: options.signal,
    });
  }

  channels(
    options: { device?: string; scope?: string; refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<UsageChannelsResponse> {
    return this.api.requestJson<UsageChannelsResponse>(buildUsageChannelsPath(options), {
      signal: options.signal,
    });
  }

  devices(
    options: { scope?: string; refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<UsageDevicesResponse> {
    return this.api.requestJson<UsageDevicesResponse>(buildUsageDevicesPath(options), {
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

  rescan(
    opts: { full?: boolean; deviceId?: string; signal?: AbortSignal } = {},
  ): Promise<UsageRescanResult> {
    return this.api.requestJson<UsageRescanResult>('/api/plugins/usage/rescan', {
      signal: opts.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full: Boolean(opts.full),
        ...(opts.deviceId && { deviceId: opts.deviceId }),
      }),
    });
  }
}
