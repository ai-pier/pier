import type { WorldBuildingSessionsResponse } from './inspector-helpers.ts';
import type {
  WorldBuildingLayout,
  WorldLayoutPut,
  WorldPreferencesPatch,
  WorldProfile,
  WorldSnapshot,
} from './model.ts';

export type WorldRequester =
  | { requestJson<T>(path: string, init?: RequestInit): Promise<T> }
  | { request<T>(path: string, init?: RequestInit): Promise<T> };

async function sendRequest<T>(
  requester: WorldRequester,
  path: string,
  init?: RequestInit,
): Promise<T> {
  if ('requestJson' in requester && typeof requester.requestJson === 'function') {
    return requester.requestJson<T>(path, init);
  }
  if ('request' in requester && typeof requester.request === 'function') {
    return requester.request<T>(path, init);
  }
  throw new Error('WorldClient requires a requester with request() or requestJson()');
}

export class WorldClient {
  private readonly requester: WorldRequester;

  constructor(requester: WorldRequester) {
    this.requester = requester;
  }

  async getSnapshot(): Promise<WorldSnapshot> {
    const res = await sendRequest<{ snapshot: WorldSnapshot }>(
      this.requester,
      '/api/plugins/world/snapshot',
    );
    return res.snapshot;
  }

  async getBuildingSessions(
    groupKey: string,
    signal?: AbortSignal,
  ): Promise<WorldBuildingSessionsResponse> {
    const qs = new URLSearchParams({ groupKey }).toString();
    return sendRequest<WorldBuildingSessionsResponse>(
      this.requester,
      `/api/plugins/world/building-sessions?${qs}`,
      signal ? { signal } : undefined,
    );
  }

  async updatePreferences(patch: WorldPreferencesPatch): Promise<WorldProfile> {
    const res = await sendRequest<{ profile: WorldProfile }>(
      this.requester,
      '/api/plugins/world/preferences',
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      },
    );
    return res.profile;
  }

  async saveLayout(input: WorldLayoutPut): Promise<WorldBuildingLayout> {
    const res = await sendRequest<{ layout: WorldBuildingLayout }>(
      this.requester,
      '/api/plugins/world/layout',
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    return res.layout;
  }

  async resetLayouts(): Promise<void> {
    await sendRequest<{ ok: boolean }>(this.requester, '/api/plugins/world/layout/reset', {
      method: 'POST',
    });
  }

  async markSessionsRead(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    await sendRequest<{ ok: boolean }>(this.requester, '/api/plugins/world/sessions/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionIds }),
    });
  }
}
