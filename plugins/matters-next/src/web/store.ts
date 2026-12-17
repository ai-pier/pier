import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  createMattersApi,
  isOpenDelegation,
  type Binding,
  type Delegation,
  type DelegationDetailResponse,
  type IntakeRecord,
  type Matter,
  type MatterSettings,
  type MattersApi,
  type ReviewRecord,
  type WorkspaceSnapshot,
} from './api.ts';

export type DrawerState =
  | null
  | { kind: 'create-matter'; parentId?: string; coordinatorSessionId?: string }
  | {
      kind: 'matter-detail';
      matterId: string;
      tab: 'new-session' | 'memory' | 'manage';
      defaultSupervisorId?: string;
      sourceSessionId?: string;
    };

export interface MattersStoreSnapshot {
  loaded: boolean;
  matters: readonly Matter[];
  bindings: readonly Binding[];
  delegations: readonly Delegation[];
  intakes: readonly IntakeRecord[];
  settings: MatterSettings | null;
  drawer: DrawerState;
  error: string;
  revision: number;
  delegationDetails: ReadonlyMap<string, { stamp: string; reviews: readonly ReviewRecord[] }>;
}

const DEFAULT_SETTINGS: MatterSettings = {
  autoGroupEnabled: true,
  autoGroupGranularity: 'project',
  dispatchProfiles: {},
};

export class MattersWebStore {
  readonly host: PierWebPluginHost;
  readonly api: MattersApi;
  private listeners = new Set<() => void>();
  private unsubHost?: () => void;
  private lastCatalogRevision?: number;
  private inflightWorkspace?: Promise<void>;
  private pendingWorkspaceRefresh = false;
  private inflightDelegations = new Set<string>();
  private disposed = false;

  private state: MattersStoreSnapshot = {
    loaded: false,
    matters: [],
    bindings: [],
    delegations: [],
    intakes: [],
    settings: null,
    drawer: null,
    error: '',
    revision: 0,
    delegationDetails: new Map(),
  };

  constructor(host: PierWebPluginHost) {
    this.host = host;
    this.api = createMattersApi(host);
    this.lastCatalogRevision = host.getState().catalogRevision;
    this.unsubHost = host.subscribe(() => {
      const rev = host.getState().catalogRevision;
      if (rev !== this.lastCatalogRevision) {
        this.lastCatalogRevision = rev;
        void this.refreshWorkspace();
      } else {
        this.emit();
      }
    });
    void this.refreshWorkspace();
    void this.refreshSettings();
  }

  dispose() {
    this.disposed = true;
    this.unsubHost?.();
    this.listeners.clear();
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): MattersStoreSnapshot => this.state;

  private emit(patch?: Partial<MattersStoreSnapshot>) {
    if (this.disposed) return;
    if (patch) {
      this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    }
    for (const fn of this.listeners) fn();
  }

  setError(error: string) {
    this.emit({ error });
  }

  clearError() {
    if (this.state.error) this.emit({ error: '' });
  }

  openCreateMatter(opts?: { parentId?: string; coordinatorSessionId?: string }) {
    this.emit({
      error: '',
      drawer: {
        kind: 'create-matter',
        parentId: opts?.parentId,
        coordinatorSessionId: opts?.coordinatorSessionId,
      },
    });
  }

  openMatterDetail(
    matterId: string,
    tab: 'new-session' | 'memory' | 'manage' = 'new-session',
    defaultSupervisorId?: string,
    sourceSessionId?: string,
  ) {
    this.emit({
      error: '',
      drawer: { kind: 'matter-detail', matterId, tab, defaultSupervisorId, sourceSessionId },
    });
  }

  closeDrawer() {
    if (this.state.drawer) this.emit({ drawer: null });
  }

  async refreshWorkspace(): Promise<void> {
    if (this.inflightWorkspace) {
      this.pendingWorkspaceRefresh = true;
      return this.inflightWorkspace;
    }
    const run = (async () => {
      try {
        do {
          this.pendingWorkspaceRefresh = false;
          const data: WorkspaceSnapshot = await this.api.workspace();
          if (this.disposed) return;
          this.emit({
            loaded: true,
            matters: data.matters,
            bindings: data.bindings,
            delegations: data.delegations,
            intakes: data.intakes,
          });
          this.host.invalidate();
        } while (this.pendingWorkspaceRefresh && !this.disposed);
      } catch (err) {
        // Keep previous snapshot on transient errors, but surface diagnostics in console.
        console.warn('[matters-next] workspace refresh failed:', err);
      } finally {
        this.inflightWorkspace = undefined;
      }
    })();
    this.inflightWorkspace = run;
    return run;
  }

  async loadSettingsStrict(): Promise<MatterSettings> {
    const settings = await this.api.settings();
    if (!this.disposed) this.emit({ settings });
    return settings;
  }

  async refreshSettings(): Promise<MatterSettings> {
    try {
      return await this.loadSettingsStrict();
    } catch (err) {
      console.warn('[matters-next] settings refresh failed:', err);
      return this.state.settings ?? DEFAULT_SETTINGS;
    }
  }

  async saveSettings(patch: Partial<MatterSettings>): Promise<MatterSettings> {
    const next = await this.api.updateSettings(patch);
    if (!this.disposed) this.emit({ settings: next });
    return next;
  }

  async loadDelegationReviews(
    delegation: Delegation,
  ): Promise<DelegationDetailResponse | undefined> {
    const stamp = `${delegation.updatedAt}:${delegation.reviewRev}:${delegation.autoRounds}:${delegation.status}`;
    const existing = this.state.delegationDetails.get(delegation.id);
    if (existing && existing.stamp === stamp) return undefined;
    const inflightKey = `${delegation.id}:${stamp}`;
    if (this.inflightDelegations.has(inflightKey)) return undefined;
    this.inflightDelegations.add(inflightKey);
    try {
      const res = await this.api.delegationDetail(delegation.id);
      if (this.disposed) return res;
      const nextMap = new Map(this.state.delegationDetails);
      nextMap.set(delegation.id, { stamp, reviews: res.reviews });
      this.emit({ delegationDetails: nextMap });
      return res;
    } catch (err) {
      console.warn('[matters-next] delegation detail refresh failed:', err);
      return undefined;
    } finally {
      this.inflightDelegations.delete(inflightKey);
    }
  }

  getBinding(sessionId: string): Binding | undefined {
    return this.state.bindings.find((b) => b.sessionId === sessionId);
  }

  getMatter(matterId: string): Matter | undefined {
    return this.state.matters.find((m) => m.id === matterId);
  }

  getDelegationForChild(sessionId: string, matterId?: string): Delegation | undefined {
    const all = this.state.delegations.filter(
      (d) => d.childSessionId === sessionId && (matterId === undefined || d.matterId === matterId),
    );
    const active = all.find(isOpenDelegation);
    if (active) return active;
    if (!all.length) return undefined;
    return [...all].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  }

  getOpenDelegationForChild(sessionId: string, matterId?: string): Delegation | undefined {
    return this.state.delegations.find(
      (d) =>
        d.childSessionId === sessionId &&
        (matterId === undefined || d.matterId === matterId) &&
        isOpenDelegation(d),
    );
  }

  getActiveCoordinators(matterId: string): Binding[] {
    const live = new Map(this.host.getState().sessions.map((s) => [s.id, s]));
    return this.state.bindings.filter((b) => {
      if (
        b.matterId !== matterId ||
        b.role !== 'coordinator' ||
        b.contextMode !== 'collaborate' ||
        b.workState !== 'active'
      )
        return false;
      const session = live.get(b.sessionId);
      return !session?.device && session?.pierMcp !== 'read';
    });
  }
}
