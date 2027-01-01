import { useEffect, useState } from 'react';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import type {
  StandbyCandidate,
  StandbyCandidatesResponse,
  StandbyDismissReturnInput,
  StandbyDuty,
  StandbyPolicy,
  StandbyPolicyPutInput,
  StandbyReturnRecipeInput,
  StandbyReturnRecipeResponse,
  StandbyReturnResponse,
  StandbyRoleScope,
  StandbyStatusResponse,
  StandbySwitchInput,
  StandbySwitchResponse,
  StandbyWorkerDuty,
} from '../model.ts';

export interface StandbySnapshot {
  loading: boolean;
  error?: string;
  policy?: StandbyPolicy;
  activeDuties: StandbyDuty[];
  activeWorkerStandby?: StandbyWorkerDuty | null;
  effectiveRoleScope?: StandbyRoleScope;
  duties: StandbyDuty[];
  candidates: StandbyCandidate[];
  matters: StandbyStatusResponse['matters'];
}

export class StandbyWebStore {
  private readonly host: PierWebPluginHost;
  private snapshot: StandbySnapshot = {
    loading: true,
    activeDuties: [],
    duties: [],
    candidates: [],
    matters: [],
  };
  private readonly listeners = new Set<() => void>();
  private inFlight?: Promise<void>;
  private unsubscribes: Array<() => void> = [];
  private started = false;
  private lastCatalogRev: number | undefined;
  private lastDisconnected: boolean | undefined;

  constructor(host: PierWebPluginHost) {
    this.host = host;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const initialState = this.host.getState();
    this.lastCatalogRev = initialState.catalogRevision;
    this.lastDisconnected = initialState.disconnected;
    if (this.host.onPluginEvent) {
      this.unsubscribes.push(
        this.host.onPluginEvent('standby', () => {
          void this.refresh();
        }),
      );
    }
    this.unsubscribes.push(
      this.host.subscribe(() => {
        const st = this.host.getState();
        const revChanged = st.catalogRevision !== this.lastCatalogRev;
        const reconnected = Boolean(this.lastDisconnected) && !st.disconnected;
        this.lastCatalogRev = st.catalogRevision;
        this.lastDisconnected = st.disconnected;
        if (revChanged || reconnected || (!this.snapshot.policy && !st.disconnected)) {
          void this.refresh();
        }
      }),
    );
    void this.refresh();
  }

  dispose(): void {
    for (const stop of this.unsubscribes.splice(0)) stop();
    this.listeners.clear();
    this.started = false;
  }

  getSnapshot(): StandbySnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    if (!this.started) this.start();
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const fn of [...this.listeners]) fn();
  }

  async refresh(): Promise<void> {
    if (this.host.getState().disconnected) return;
    if (this.inFlight) return this.inFlight;
    const task = (async () => {
      try {
        const [status, cand] = await Promise.all([
          this.host.request<StandbyStatusResponse>('/api/plugins/standby/status'),
          this.host.request<StandbyCandidatesResponse>('/api/plugins/standby/candidates'),
        ]);
        this.snapshot = {
          loading: false,
          policy: status.policy,
          activeDuties: status.activeDuties,
          activeWorkerStandby: status.activeWorkerStandby ?? null,
          ...(status.effectiveRoleScope && { effectiveRoleScope: status.effectiveRoleScope }),
          duties: status.duties,
          candidates: cand.candidates,
          matters: status.matters,
        };
      } catch (err) {
        this.snapshot = {
          ...this.snapshot,
          loading: false,
          error: err instanceof Error ? err.message : '加载自动顶班状态失败',
        };
      }
      this.emit();
      this.host.invalidate();
    })();
    this.inFlight = task;
    try {
      await task;
    } finally {
      if (this.inFlight === task) this.inFlight = undefined;
    }
  }

  findActiveDutyForSession(sessionId: string): StandbyDuty | undefined {
    return this.snapshot.activeDuties.find(
      (d) =>
        (d.status === 'on_duty' || d.status === 'origin_recovered') &&
        (d.standbySessionId === sessionId || d.originSessionId === sessionId),
    );
  }

  async savePolicy(patch: StandbyPolicyPutInput): Promise<StandbyPolicy> {
    const res = await this.host.request<{ policy: StandbyPolicy }>('/api/plugins/standby/policy', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    await this.refresh();
    return res.policy;
  }

  async switchChannel(input: StandbySwitchInput): Promise<StandbySwitchResponse> {
    const res = await this.host.request<StandbySwitchResponse>('/api/plugins/standby/switch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    await this.refresh();
    this.host.refreshCatalog();
    return res;
  }

  async returnToOrigin(input: {
    dutyId?: string;
    sessionId?: string;
  }): Promise<StandbyReturnResponse> {
    const res = await this.host.request<StandbyReturnResponse>('/api/plugins/standby/return', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    await this.refresh();
    this.host.refreshCatalog();
    return res;
  }

  async returnRecipe(input: StandbyReturnRecipeInput = {}): Promise<StandbyReturnRecipeResponse> {
    const res = await this.host.request<StandbyReturnRecipeResponse>(
      '/api/plugins/standby/return-recipe',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    await this.refresh();
    this.host.refreshCatalog();
    return res;
  }

  async dismissReturn(input: StandbyDismissReturnInput): Promise<void> {
    await this.host.request('/api/plugins/standby/dismiss-return', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    await this.refresh();
  }
}

export function useStandbySnapshot(store: StandbyWebStore): StandbySnapshot {
  const [snap, setSnap] = useState<StandbySnapshot>(() => store.getSnapshot());
  useEffect(() => {
    setSnap(store.getSnapshot());
    return store.subscribe(() => setSnap(store.getSnapshot()));
  }, [store]);
  return snap;
}

export function shortStandbyLabel(label: string, model?: string): string {
  const raw = model?.trim() || label.trim();
  if (raw.length <= 18) return raw;
  const parts = raw
    .split(/[·/]/)
    .map((p) => p.trim())
    .filter(Boolean);
  const tail = parts.at(-1) ?? raw;
  return tail.length <= 18 ? tail : `${tail.slice(0, 17)}…`;
}
