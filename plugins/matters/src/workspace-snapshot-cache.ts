import { createHash } from 'node:crypto';
import type {
  MatterDelegation,
  MatterExperimentalSettings,
  MatterSessionBinding,
  MatterWorkspaceSnapshot,
} from './model.ts';
import { isPilotCoordinator } from './coordinator.ts';
import { pickPreferredDelegation } from './delegation-precedence.ts';
import {
  COMPACT_TERMINAL_GOAL_CHARS,
  compareCompactTerminalOrder,
} from './store-compact-snapshot.ts';
import type { MattersStoreLike } from './store-types.ts';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isTerminalDelegation(status: MatterDelegation['status']): boolean {
  return status === 'completed' || status === 'cancelled';
}

function compactTerminalDelegation(d: MatterDelegation): MatterDelegation {
  const goal =
    d.goal.length > COMPACT_TERMINAL_GOAL_CHARS
      ? `${d.goal.slice(0, COMPACT_TERMINAL_GOAL_CHARS)}…`
      : d.goal;
  return {
    id: d.id,
    matterId: d.matterId,
    supervisorSessionId: d.supervisorSessionId,
    childSessionId: d.childSessionId,
    goal,
    status: d.status,
    ...(d.dispatchMode !== undefined && { dispatchMode: d.dispatchMode }),
    autoRounds: d.autoRounds,
    maxAutoRounds: d.maxAutoRounds,
    escalationRevision: d.escalationRevision,
    inputRev: d.inputRev,
    pendingCallback: d.pendingCallback,
    ...(d.worktreePath !== undefined && { worktreePath: d.worktreePath }),
    ...(d.worktreeBranch !== undefined && { worktreeBranch: d.worktreeBranch }),
    ...(d.worktreeRepoRoot !== undefined && { worktreeRepoRoot: d.worktreeRepoRoot }),
    ...(d.worktreeManaged !== undefined && { worktreeManaged: d.worktreeManaged }),
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    ...(d.completedAt !== undefined && { completedAt: d.completedAt }),
  };
}

function compactBinding(b: MatterSessionBinding): MatterSessionBinding {
  if (!b.lastDigest) return b;
  return {
    ...b,
    lastDigest: '',
  };
}

/**
 * Produces a UI-safe compact projection of `MatterWorkspaceSnapshot` for the sidebar/home
 * workbench (`?compact=1`). Every non-terminal delegation and every `worktreeManaged` delegation
 * is preserved, and the winning terminal delegation per `(matterId, supervisorSessionId, childSessionId)`
 * is selected via {@link pickPreferredDelegation} so sidebar tree nesting, badges, escalations,
 * matter-scoped history folding, and worktree actions stay 100% identical to the full snapshot.
 */
export function compactWorkspaceSnapshot(
  snapshot: MatterWorkspaceSnapshot,
): MatterWorkspaceSnapshot {
  const openDelegations: MatterDelegation[] = [];
  const worktreeTerminalById = new Map<string, MatterDelegation>();
  const bestTerminalByTuple = new Map<string, MatterDelegation>();

  for (const d of snapshot.delegations) {
    if (!isTerminalDelegation(d.status)) {
      openDelegations.push(d);
      continue;
    }
    if (d.worktreeManaged) {
      worktreeTerminalById.set(d.id, compactTerminalDelegation(d));
    }
    const tupleKey = `${d.matterId}\0${d.supervisorSessionId}\0${d.childSessionId}`;
    bestTerminalByTuple.set(
      tupleKey,
      pickPreferredDelegation(bestTerminalByTuple.get(tupleKey), d),
    );
  }

  const extraBestTerminals: MatterDelegation[] = [];
  for (const best of bestTerminalByTuple.values()) {
    if (!worktreeTerminalById.has(best.id)) {
      extraBestTerminals.push(compactTerminalDelegation(best));
    }
  }
  extraBestTerminals.sort(compareCompactTerminalOrder);
  const compactDelegations: MatterDelegation[] = [
    ...openDelegations,
    ...worktreeTerminalById.values(),
    ...extraBestTerminals,
  ];

  return {
    ...snapshot,
    bindings: snapshot.bindings.map(compactBinding),
    delegations: compactDelegations,
  };
}

/**
 * RFC 9110 weak comparison for `If-None-Match` against a quoted ETag (handles strong `"x"` and
 * compression-weakened `W/"x"` forms as well as comma-separated lists and `*`).
 */
export function matchesIfNoneMatch(
  rawHeader: string | string[] | undefined,
  etag: string,
): string | undefined {
  if (!rawHeader) return undefined;
  const header = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader;
  const weakEtag = etag.startsWith('W/') ? etag : `W/${etag}`;
  const strongEtag = etag.startsWith('W/') ? etag.slice(2) : etag;
  return header
    .split(',')
    .map((entry) => entry.trim())
    .find((entry) => entry === '*' || entry === strongEtag || entry === weakEtag);
}

export interface SerializedWorkspaceResponse {
  etag: string;
  json: string;
}

interface CachedVariant {
  intakesDigest: string;
  coordinatorRevision?: number;
  etag: string;
  json: string;
}

export class WorkspaceSnapshotCache {
  private readonly store: MattersStoreLike;
  private readonly supportsServerEscalationResolve: boolean;
  private cachedRev: number | undefined;
  private cachedBase: MatterWorkspaceSnapshot | undefined;
  private cachedCompactBase: MatterWorkspaceSnapshot | undefined;
  private cachedExperimental: MatterExperimentalSettings | undefined;
  private variants = new Map<string, CachedVariant>();

  constructor(store: MattersStoreLike, supportsServerEscalationResolve: boolean) {
    this.store = store;
    this.supportsServerEscalationResolve = supportsServerEscalationResolve;
  }

  private invalidateCache(): void {
    this.cachedRev = undefined;
    this.cachedBase = undefined;
    this.cachedCompactBase = undefined;
    this.cachedExperimental = undefined;
    this.variants.clear();
  }

  private async ensureBaseForCurrentRevision(): Promise<{
    revision: number;
    base: MatterWorkspaceSnapshot;
    cacheable: boolean;
  }> {
    const revBefore = this.store.revision;
    if (this.cachedBase && this.cachedRev === revBefore) {
      return { revision: revBefore, base: this.cachedBase, cacheable: true };
    }
    const raw = await this.store.workspaceSnapshot();
    const base: MatterWorkspaceSnapshot = {
      ...raw,
      capabilities: {
        serverEscalationResolve: this.supportsServerEscalationResolve,
      },
    };
    const revAfter = this.store.revision;
    if (revAfter !== revBefore || raw.revision !== revBefore) {
      this.invalidateCache();
      return { revision: raw.revision, base, cacheable: false };
    }
    if (this.cachedRev !== revBefore) {
      this.cachedRev = revBefore;
      this.cachedCompactBase = undefined;
      this.cachedExperimental = undefined;
      this.variants.clear();
    }
    this.cachedBase = base;
    return { revision: revBefore, base, cacheable: true };
  }

  private async ensureCompactForCurrentRevision(): Promise<{
    revision: number;
    compactBase: MatterWorkspaceSnapshot;
    cacheable: boolean;
  }> {
    const revBefore = this.store.revision;
    if (this.cachedCompactBase && this.cachedRev === revBefore) {
      return { revision: revBefore, compactBase: this.cachedCompactBase, cacheable: true };
    }
    if (this.cachedBase && this.cachedRev === revBefore) {
      this.cachedCompactBase = compactWorkspaceSnapshot(this.cachedBase);
      return { revision: revBefore, compactBase: this.cachedCompactBase, cacheable: true };
    }
    if (this.store.compactWorkspaceSnapshot) {
      const raw = await this.store.compactWorkspaceSnapshot();
      const compactBase: MatterWorkspaceSnapshot = {
        ...raw,
        capabilities: {
          serverEscalationResolve: this.supportsServerEscalationResolve,
        },
      };
      const revAfter = this.store.revision;
      if (revAfter !== revBefore || raw.revision !== revBefore) {
        this.invalidateCache();
        return { revision: raw.revision, compactBase, cacheable: false };
      }
      if (this.cachedRev !== revBefore) {
        this.cachedRev = revBefore;
        this.cachedBase = undefined;
        this.cachedExperimental = undefined;
        this.variants.clear();
      }
      this.cachedCompactBase = compactBase;
      return { revision: revBefore, compactBase, cacheable: true };
    }
    const { revision, base, cacheable } = await this.ensureBaseForCurrentRevision();
    const compactBase = compactWorkspaceSnapshot(base);
    if (cacheable) {
      this.cachedCompactBase = compactBase;
    }
    return { revision, compactBase, cacheable };
  }

  async getBaseSnapshot(compact: boolean): Promise<{
    revision: number;
    snapshot: MatterWorkspaceSnapshot;
    cacheable: boolean;
  }> {
    if (!compact) {
      const { revision, base, cacheable } = await this.ensureBaseForCurrentRevision();
      return { revision, snapshot: base, cacheable };
    }
    const { revision, compactBase, cacheable } = await this.ensureCompactForCurrentRevision();
    return { revision, snapshot: compactBase, cacheable };
  }

  async getAdminResponse(compact: boolean): Promise<SerializedWorkspaceResponse> {
    const { revision, snapshot, cacheable } = await this.getBaseSnapshot(compact);
    const experimental =
      cacheable && this.cachedExperimental
        ? this.cachedExperimental
        : await this.store.getExperimentalSettings();
    const stillFreshAfterExp = cacheable && this.store.revision === revision;
    if (stillFreshAfterExp && !this.cachedExperimental) {
      this.cachedExperimental = experimental;
    }
    const pilot = experimental.enabled && experimental.autoGroupEnabled;
    const intakes = pilot ? await this.store.listActiveIntakes() : [];
    const coordinatorRevision = pilot ? this.store.coordinatorRevision : undefined;
    const stillFresh = stillFreshAfterExp && this.store.revision === revision;
    const intakesDigest =
      intakes.length === 0 ? '0' : sha256Hex(JSON.stringify(intakes)).slice(0, 16);
    const variantKey = compact ? 'admin:compact' : 'admin:full';
    if (stillFresh) {
      const hit = this.variants.get(variantKey);
      if (
        hit &&
        hit.intakesDigest === intakesDigest &&
        hit.coordinatorRevision === coordinatorRevision
      ) {
        return { etag: hit.etag, json: hit.json };
      }
    }
    const unboundCoordinatorIds = pilot
      ? (await this.store.unboundCoordinators())
          .filter((state) => isPilotCoordinator(state))
          .map((state) => state.sessionId)
      : [];
    const payload: MatterWorkspaceSnapshot = {
      ...snapshot,
      experimental,
      intakes,
      ...(unboundCoordinatorIds.length > 0 && { unboundCoordinatorIds }),
    };
    const json = JSON.stringify(payload);
    const etag = `"mw-a-${revision}-${compact ? 'c' : 'f'}-${sha256Hex(json).slice(0, 24)}"`;
    if (
      stillFresh &&
      this.cachedRev === revision &&
      this.store.revision === revision &&
      (!pilot || this.store.coordinatorRevision === coordinatorRevision)
    ) {
      this.variants.set(variantKey, { intakesDigest, coordinatorRevision, etag, json });
    }
    return { etag, json };
  }

  async getAnonymousResponse(compact: boolean): Promise<SerializedWorkspaceResponse> {
    const { revision, snapshot, cacheable } = await this.getBaseSnapshot(compact);
    const variantKey = compact ? 'anon:compact' : 'anon:full';
    if (cacheable && this.store.revision === revision) {
      const hit = this.variants.get(variantKey);
      if (hit) {
        return { etag: hit.etag, json: hit.json };
      }
    }
    const json = JSON.stringify(snapshot);
    const etag = `"mw-n-${revision}-${compact ? 'c' : 'f'}-${sha256Hex(json).slice(0, 24)}"`;
    if (cacheable && this.cachedRev === revision && this.store.revision === revision) {
      this.variants.set(variantKey, { intakesDigest: '', etag, json });
    }
    return { etag, json };
  }

  serializeScopedUserResponse(input: {
    revision: number;
    principalId: string;
    principalRole: string;
    compact: boolean;
    payload: MatterWorkspaceSnapshot;
  }): SerializedWorkspaceResponse {
    const json = JSON.stringify(input.payload);
    const scopeHash = sha256Hex(
      `${input.principalRole}\0${input.principalId}\0${input.compact ? 'c' : 'f'}\0${json}`,
    ).slice(0, 24);
    const etag = `"mw-u-${input.revision}-${scopeHash}"`;
    return { etag, json };
  }
}
