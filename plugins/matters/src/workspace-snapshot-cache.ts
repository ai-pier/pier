import { createHash } from 'node:crypto';
import type {
  MatterDelegation,
  MatterExperimentalSettings,
  MatterIntakeRecord,
  MatterSessionBinding,
  MatterWorkspaceSnapshot,
} from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

const COMPACT_TERMINAL_GOAL_CHARS = 200;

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
 * is preserved, and the latest `completed` delegation per `(supervisorSessionId, childSessionId)`
 * is retained so sidebar tree nesting, badges, escalations, and worktree actions stay identical.
 */
export function compactWorkspaceSnapshot(
  snapshot: MatterWorkspaceSnapshot,
): MatterWorkspaceSnapshot {
  const openDelegations: MatterDelegation[] = [];
  const worktreeTerminal: MatterDelegation[] = [];
  const latestCompletedByPair = new Map<string, MatterDelegation>();

  for (const d of snapshot.delegations) {
    if (!isTerminalDelegation(d.status)) {
      openDelegations.push(d);
      continue;
    }
    if (d.worktreeManaged) {
      worktreeTerminal.push(compactTerminalDelegation(d));
      continue;
    }
    if (d.status === 'cancelled') continue;
    const pairKey = `${d.supervisorSessionId}\0${d.childSessionId}`;
    const prev = latestCompletedByPair.get(pairKey);
    if (!prev || d.updatedAt > prev.updatedAt) {
      latestCompletedByPair.set(pairKey, d);
    }
  }

  const compactDelegations: MatterDelegation[] = [
    ...openDelegations,
    ...worktreeTerminal,
    ...[...latestCompletedByPair.values()].map(compactTerminalDelegation),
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

  private async ensureBaseForCurrentRevision(): Promise<{
    revision: number;
    base: MatterWorkspaceSnapshot;
  }> {
    const rev = this.store.revision;
    if (this.cachedBase && this.cachedRev === rev) {
      return { revision: rev, base: this.cachedBase };
    }
    const raw = await this.store.workspaceSnapshot();
    const base: MatterWorkspaceSnapshot = {
      ...raw,
      capabilities: {
        serverEscalationResolve: this.supportsServerEscalationResolve,
      },
    };
    const nextRev = this.store.revision;
    this.cachedRev = nextRev;
    this.cachedBase = base;
    this.cachedCompactBase = undefined;
    this.cachedExperimental = undefined;
    this.variants.clear();
    return { revision: nextRev, base };
  }

  async getBaseSnapshot(compact: boolean): Promise<{
    revision: number;
    snapshot: MatterWorkspaceSnapshot;
  }> {
    const { revision, base } = await this.ensureBaseForCurrentRevision();
    if (!compact) return { revision, snapshot: base };
    if (!this.cachedCompactBase) {
      this.cachedCompactBase = compactWorkspaceSnapshot(base);
    }
    return { revision, snapshot: this.cachedCompactBase };
  }

  async getAdminResponse(compact: boolean): Promise<SerializedWorkspaceResponse> {
    const { revision, snapshot } = await this.getBaseSnapshot(compact);
    if (!this.cachedExperimental) {
      this.cachedExperimental = await this.store.getExperimentalSettings();
    }
    const intakes: MatterIntakeRecord[] = await this.store.listActiveIntakes();
    const intakesDigest =
      intakes.length === 0 ? '0' : sha256Hex(JSON.stringify(intakes)).slice(0, 16);
    const variantKey = compact ? 'admin:compact' : 'admin:full';
    const hit = this.variants.get(variantKey);
    if (hit && hit.intakesDigest === intakesDigest) {
      return { etag: hit.etag, json: hit.json };
    }
    const payload: MatterWorkspaceSnapshot = {
      ...snapshot,
      experimental: this.cachedExperimental,
      intakes,
    };
    const json = JSON.stringify(payload);
    const etag = `"mw-a-${revision}-${compact ? 'c' : 'f'}-${sha256Hex(json).slice(0, 24)}"`;
    this.variants.set(variantKey, { intakesDigest, etag, json });
    return { etag, json };
  }

  async getAnonymousResponse(compact: boolean): Promise<SerializedWorkspaceResponse> {
    const { revision, snapshot } = await this.getBaseSnapshot(compact);
    const variantKey = compact ? 'anon:compact' : 'anon:full';
    const hit = this.variants.get(variantKey);
    if (hit) {
      return { etag: hit.etag, json: hit.json };
    }
    const json = JSON.stringify(snapshot);
    const etag = `"mw-n-${revision}-${compact ? 'c' : 'f'}-${sha256Hex(json).slice(0, 24)}"`;
    this.variants.set(variantKey, { intakesDigest: '', etag, json });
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
