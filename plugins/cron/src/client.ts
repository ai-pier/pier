import type {
  CreateCronJobInput,
  CronDeleteResponse,
  CronHistoryResponse,
  CronJobResponse,
  CronJobsListQuery,
  CronJobsListResponse,
  CronRunResponse,
  UpdateCronJobInput,
} from './model.ts';

export interface CronJsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

export function buildCronJobsPath(query: CronJobsListQuery = {}): string {
  const params = new URLSearchParams();
  if (query.enabled !== undefined) params.set('enabled', query.enabled ? 'true' : 'false');
  if (query.sessionId) params.set('sessionId', query.sessionId);
  if (query.kind) params.set('kind', query.kind);
  return '/api/plugins/cron/jobs' + (params.size ? '?' + params : '');
}

export function buildCronJobPath(id: string): string {
  return '/api/plugins/cron/jobs/' + encodeURIComponent(id);
}

export function buildCronRunPath(id: string): string {
  return '/api/plugins/cron/jobs/' + encodeURIComponent(id) + '/run';
}

export function buildCronRunsPath(id: string, limit?: number): string {
  const params = new URLSearchParams();
  if (limit !== undefined) params.set('limit', String(limit));
  return (
    '/api/plugins/cron/jobs/' + encodeURIComponent(id) + '/runs' + (params.size ? '?' + params : '')
  );
}

export class CronClient {
  private readonly api: CronJsonClient;

  constructor(api: CronJsonClient) {
    this.api = api;
  }

  list(query: CronJobsListQuery = {}): Promise<CronJobsListResponse> {
    return this.api.requestJson<CronJobsListResponse>(buildCronJobsPath(query));
  }

  get(id: string): Promise<CronJobResponse> {
    return this.api.requestJson<CronJobResponse>(buildCronJobPath(id));
  }

  create(input: CreateCronJobInput): Promise<CronJobResponse> {
    return this.api.requestJson<CronJobResponse>('/api/plugins/cron/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  update(id: string, input: UpdateCronJobInput): Promise<CronJobResponse> {
    return this.api.requestJson<CronJobResponse>(buildCronJobPath(id), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  remove(id: string): Promise<CronDeleteResponse> {
    return this.api.requestJson<CronDeleteResponse>(buildCronJobPath(id), {
      method: 'DELETE',
    });
  }

  run(id: string): Promise<CronRunResponse> {
    return this.api.requestJson<CronRunResponse>(buildCronRunPath(id), {
      method: 'POST',
    });
  }

  history(id: string, limit?: number): Promise<CronHistoryResponse> {
    return this.api.requestJson<CronHistoryResponse>(buildCronRunsPath(id, limit));
  }
}
