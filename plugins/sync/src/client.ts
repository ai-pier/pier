import type {
  AssetScope,
  GitBackupConfig,
  SyncAsset,
  SyncAssetKind,
  SyncAssetPayload,
  SyncAssetRevision,
  SyncConflict,
  SyncConflictResolution,
  SyncPlan,
  SyncSnapshot,
} from './model.ts';

export interface SyncJsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

export class SyncClient {
  private readonly api: SyncJsonClient;

  constructor(api: SyncJsonClient) {
    this.api = api;
  }

  status(options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<Record<string, unknown>>('/api/sync/status', options);
  }

  async listAssets(
    options: { kind?: SyncAssetKind; includeDeleted?: boolean; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams();
    if (options.kind) params.set('kind', options.kind);
    if (options.includeDeleted) params.set('includeDeleted', '1');
    const res = await this.api.requestJson<{ assets: SyncAsset[] }>(
      '/api/sync/assets' + (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
    return res.assets;
  }

  getAsset(kind: SyncAssetKind, key: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ asset: SyncAsset; revisions: SyncAssetRevision[] }>(
      `/api/sync/assets/${encodeURIComponent(kind)}/${encodeURIComponent(key)}`,
      options,
    );
  }

  upsertAsset(
    input: {
      kind: SyncAssetKind;
      key: string;
      title?: string;
      payload: SyncAssetPayload;
      scope?: AssetScope;
      expectedRevision?: number;
    },
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<{ asset: SyncAsset }>('/api/sync/assets', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  updateAsset(
    kind: SyncAssetKind,
    key: string,
    input: {
      title?: string;
      payload: SyncAssetPayload;
      scope?: AssetScope;
      expectedRevision?: number;
    },
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<{ asset: SyncAsset }>(
      `/api/sync/assets/${encodeURIComponent(kind)}/${encodeURIComponent(key)}`,
      {
        signal: options.signal,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }

  deleteAsset(kind: SyncAssetKind, key: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ deleted: boolean; asset: SyncAsset }>(
      `/api/sync/assets/${encodeURIComponent(kind)}/${encodeURIComponent(key)}`,
      { signal: options.signal, method: 'DELETE' },
    );
  }

  listDevices(options: { probe?: boolean; signal?: AbortSignal } = {}) {
    const suffix = options.probe ? '?probe=1' : '';
    return this.api.requestJson<{ devices: Array<Record<string, unknown>> }>(
      '/api/sync/devices' + suffix,
      { signal: options.signal },
    );
  }

  getDevice(deviceId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ device: Record<string, unknown> }>(
      '/api/sync/devices/' + encodeURIComponent(deviceId),
      options,
    );
  }

  updateDevice(
    deviceId: string,
    input: { enabled?: boolean; deviceTags?: string[] },
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<{ state: Record<string, unknown> }>(
      '/api/sync/devices/' + encodeURIComponent(deviceId),
      {
        signal: options.signal,
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }

  createPlan(input: { deviceIds?: string[] } = {}, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ plan: SyncPlan }>('/api/sync/plans', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  listPlans(options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ plans: SyncPlan[] }>('/api/sync/plans', options);
  }

  getPlan(planId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ plan: SyncPlan }>(
      '/api/sync/plans/' + encodeURIComponent(planId),
      options,
    );
  }

  applyPlan(planId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{
      plan: SyncPlan;
      snapshots: SyncSnapshot[];
      conflicts: SyncConflict[];
    }>(`/api/sync/plans/${encodeURIComponent(planId)}/apply`, {
      signal: options.signal,
      method: 'POST',
    });
  }

  listConflicts(options: { status?: 'open' | 'resolved'; signal?: AbortSignal } = {}) {
    const suffix = options.status ? `?status=${encodeURIComponent(options.status)}` : '';
    return this.api.requestJson<{ conflicts: SyncConflict[] }>('/api/sync/conflicts' + suffix, {
      signal: options.signal,
    });
  }

  resolveConflict(
    conflictId: string,
    resolution: SyncConflictResolution,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<{ conflict: SyncConflict; asset?: SyncAsset }>(
      `/api/sync/conflicts/${encodeURIComponent(conflictId)}/resolve`,
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution }),
      },
    );
  }

  listSnapshots(options: { deviceId?: string; limit?: number; signal?: AbortSignal } = {}) {
    const params = new URLSearchParams();
    if (options.deviceId) params.set('deviceId', options.deviceId);
    if (options.limit) params.set('limit', String(options.limit));
    return this.api.requestJson<{ snapshots: SyncSnapshot[] }>(
      '/api/sync/snapshots' + (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
  }

  rollbackSnapshot(snapshotId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{
      snapshot: SyncSnapshot;
      result: { rolledBack: boolean; snapshotId: string; filePath: string };
    }>(`/api/sync/snapshots/${encodeURIComponent(snapshotId)}/rollback`, {
      signal: options.signal,
      method: 'POST',
    });
  }

  getBackup(options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ backup: GitBackupConfig }>('/api/sync/backup', options);
  }

  updateBackup(
    input: { enabled?: boolean; remoteUrl?: string; branch?: string; autoBackup?: boolean },
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<{ backup: GitBackupConfig }>('/api/sync/backup', {
      signal: options.signal,
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  runBackup(options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{
      result: { status: string; commit?: string; error?: string; exportedAssets: number };
      backup: GitBackupConfig;
    }>('/api/sync/backup/run', {
      signal: options.signal,
      method: 'POST',
    });
  }
}
