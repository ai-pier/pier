import {
  createQuotaBinding,
  type QuotaBinding,
  type SessionQuotaBinding,
} from './quota-binding.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { defaultModelDiscoveryDirectory } from './model-discovery-directory.ts';
import { isAbsolute } from 'node:path';
import type {
  Adapter,
  AdapterDetailReadOptions,
  Agent,
  CatalogScan,
  ControlledAssetRef,
  Decision,
  Detail,
  DetailReadOptions,
  PierMcpAccess,
  ForkAdapterOptions,
  HistoryPage,
  HistoryObservationRequest,
  SessionHistoryRequest,
  InputBindingLookup,
  InputIdentityCapability,
  Message,
  NativeChange,
  NativeDetail,
  NativeObservation,
  NativeStreamUpdate,
  NativeSession,
  QuestionResponse,
  TurnDelivery,
  ReplyImage,
  ReplySettings,
  ModelCatalogOptions,
  Session,
  SessionArtifact,
  SessionList,
  SessionMcpScope,
  SessionPromptsResponse,
  SourceIssue,
  ToolBodyRef,
  TrustDomain,
} from './index.ts';
import {
  agentIdPattern,
  agentName,
  applyActivityTransientNotice,
  attachScopedDetailFailure,
  classifyArtifactMetadata,
  PierError,
  historyLimits,
  nativeIdPattern,
  nativeProviderId,
  normalizeCliNotInstalledError,
  normalizeNativeGroups,
  resolveAdapterBoundCwd,
  normalizeSourceIssueSeverity,
  resolveAdapterPermissionModes,
  sanitizeDefaultSessionTitle,
} from './index.ts';
import {
  AROUND_TURN_MAX_LENGTH,
  PromptPageAnchorIndex,
  collectSessionPromptsFromAdapter,
  readSessionHistoryAroundTurn,
} from './session-prompts.ts';
import { selectLatestPlan } from './timeline.ts';
import {
  extractSessionArtifactReferences,
  normalizeArtifactPathInput,
  readSessionArtifactFile,
} from './artifact.ts';
import { ServiceOwnership } from './session-ownership-service.ts';
import { ObserveScopeCache, type ObservedScope } from './observe-scope-cache.ts';
import { collectLocalSessionCatalog } from './session-catalog.ts';
import type { SessionOwnershipStore } from './session-ownership.ts';
import { validateServiceBindings, type ServiceBindingRoot } from './service-bindings.ts';
import {
  resolveNativeSessionFromBindings,
  type ResolveNativeSessionParams,
} from './service-resolve.ts';
import { assertAdapterSupportsDisallowedTools, normalizeReplySettings } from './tool-policy.ts';
import { assertNativeReplySettingsAllowed } from './service-settings-validation.ts';
import {
  deduplicateProjectedUserInputs,
  projectInputBindingsOntoMessages,
  syncObservedNativeBindings,
} from './input-binding/projection.ts';
import {
  countProvisionalOnlyTurns,
  reconcileProjectedDetailMetadata,
} from './input-binding/provisional-detail.ts';

export interface PierServiceOptions {
  ownership?: SessionOwnershipStore;
  inputBindings?: InputBindingLookup;
  startupIssues?: readonly SourceIssue[];
  roots?: readonly string[] | null;
  /** Bound a single runtime's catalog enumeration. Defaults to the core timeout. */
  catalogSourceTimeoutMs?: number;
}

export interface Binding {
  adapter: Adapter;
  source: string;
  label?: string;
  /** Stable identity for the storage family. Compatible runtimes can keep existing public IDs. */
  identityNamespace?: Agent;
  /** Optional read-only trust domain boundary declared by this runtime binding. */
  readonly trustDomain?: TrustDomain;
}

export interface SessionVisibilityFence {
  readonly sessionId: string;
  readonly scopeToken: number;
  readonly positiveSeq: number;
  readonly ownershipGeneration: number | undefined;
  readonly scanRevision: number;
}

export type SessionSummaryLookupResult =
  | { readonly status: 'found'; readonly session: Session }
  | { readonly status: 'excluded' }
  | { readonly status: 'stale' }
  | { readonly status: 'missing' };

type Scope = (session: Pick<NativeSession, 'cwd'>) => boolean;
// Runtime v1 adapters can call the provider without forwarding scope. Preserve the identity
// across asynchronous adapter calls without sharing mutable state between concurrent turns.
const mcpScope = new AsyncLocalStorage<SessionMcpScope>();
export const currentSessionMcpScope = () => mcpScope.getStore();
async function validatePermission(
  adapter: Adapter,
  mode?: string,
  nativeId?: string,
  label?: string,
) {
  if (!mode) return;
  if (!adapter.permissionModes) {
    throw new PierError('permission_mode_unavailable', '当前来源不支持此权限模式。', 409);
  }
  const modes = await resolveAdapterPermissionModes(adapter, nativeId, label);
  if (!modes.some((item) => item.id === mode)) {
    throw new PierError('permission_mode_unavailable', '当前来源不支持此权限模式。', 409);
  }
}
function notFound(): never {
  throw new PierError('session_not_found', '当前来源或授权范围中没有这段会话', 404);
}

type RuntimeV1AdapterCompat = {
  readonly supportsDialogueMcp?: boolean;
  dialogueMcpAccess?(nativeId: string): PierMcpAccess | undefined;
};

function adapterSupportsMcp(adapter: Adapter): boolean {
  return (
    adapter.supportsPierMcp === true ||
    (adapter as Adapter & RuntimeV1AdapterCompat).supportsDialogueMcp === true
  );
}

function adapterMcpAccess(adapter: Adapter, nativeId: string): PierMcpAccess | undefined {
  return (
    adapter.pierMcpAccess?.(nativeId) ??
    (adapter as Adapter & RuntimeV1AdapterCompat).dialogueMcpAccess?.(nativeId)
  );
}

const MAX_LOCAL_BOUNDED_TURNS = 200;

function checkHistoryTurns(turns: number) {
  if (!Number.isSafeInteger(turns) || turns < 1 || turns > historyLimits.maxTurns)
    throw new PierError('invalid_request', '历史页的轮次数量无效。', 400);
}

function checkLocalBoundedTurns(turns: number) {
  if (!Number.isSafeInteger(turns) || turns < 1 || turns > MAX_LOCAL_BOUNDED_TURNS)
    throw new PierError('invalid_request', '历史页的轮次数量无效。', 400);
}

export function runtimeSourcePrefix(identityNamespace: Agent, source: string) {
  return identityNamespace + '.' + createHash('sha256').update(source).digest('hex').slice(0, 24);
}

// The ID encodes the configured data source, not a row position in a prior list.
export class PierService {
  private readonly bindings = new Map<string, Adapter>();
  private readonly roots = new Map<string, ServiceBindingRoot>();
  private readonly labels = new Map<Agent, string>();
  private readonly visible: Scope;
  private readonly ownership: ServiceOwnership;
  private readonly observeScopes = new ObserveScopeCache();
  private readonly visibilityExcluded = new Set<string>();
  private readonly activeObservers = new Set<{
    onChange: (id: string, change: NativeChange) => void;
    onError: (agent: Agent, error: unknown, sessionId?: string) => void;
    stops: Map<string, () => void>;
    closed: boolean;
  }>();
  private bindingGeneration = 0;
  private ownershipInitialization?: Promise<void>;
  readonly ownershipEnabled: boolean;
  // Facts that failed before any adapter binding existed (e.g. a broken
  // runtime extension). They stay observable in every catalog response.
  private startupIssues: SourceIssue[];
  // Most recent local catalog issues, so management surfaces can associate
  // live source warnings (e.g. CLI missing) without triggering a new scan.
  private catalogIssueCache: SourceIssue[] = [];
  private catalogScanCompleted = false;
  private readonly discoveryRoots: readonly string[];
  private readonly catalogSourceTimeoutMs?: number;
  private inputBindings?: InputBindingLookup;
  private readonly promptAnchors = new PromptPageAnchorIndex();
  constructor(bindings: Binding[], visible: Scope, options: PierServiceOptions = {}) {
    if (typeof visible !== 'function') throw new Error('a visibility policy is required');
    this.visible = visible;
    this.inputBindings = options.inputBindings;
    this.startupIssues = (options.startupIssues ?? []).map((issue) => {
      const severity =
        issue.severity ??
        (normalizeSourceIssueSeverity(issue.code) === 'warning' ? 'warning' : undefined);
      return severity ? { ...issue, severity } : { ...issue };
    });
    this.discoveryRoots = options.roots ? [...options.roots] : [];
    this.catalogSourceTimeoutMs = options.catalogSourceTimeoutMs;
    const initial = validateServiceBindings(bindings, runtimeSourcePrefix);
    for (const [key, adapter] of initial.nextBindings) this.bindings.set(key, adapter);
    for (const [key, root] of initial.nextRoots) this.roots.set(key, root);
    for (const [agent, label] of initial.nextLabels) this.labels.set(agent, label);
    this.ownershipEnabled = !!options.ownership;
    this.ownership = new ServiceOwnership(this.bindings, options.ownership);
  }

  /** Update observable runtime-load issues (e.g. after detached broker reload isolates or recovers a broken extension). */
  setStartupIssues(issues: readonly SourceIssue[]): void {
    this.startupIssues = issues.map((issue) => {
      const severity =
        issue.severity ??
        (normalizeSourceIssueSeverity(issue.code) === 'warning' ? 'warning' : undefined);
      return severity ? { ...issue, severity } : { ...issue };
    });
  }

  /**
   * Synchronize live adapter bindings (e.g. after a detached runtime-broker
   * reload adds, updates, or removes hosted runtimes) without restarting the
   * daemon or recreating PierService.
   */
  syncBindings(bindings: readonly Binding[]): void {
    const { nextBindings, nextRoots, nextLabels } = validateServiceBindings(
      bindings,
      runtimeSourcePrefix,
    );
    const removedKeys: string[] = [];
    for (const key of this.bindings.keys()) {
      if (!nextBindings.has(key)) removedKeys.push(key);
    }
    const addedEntries: Array<[string, Adapter]> = [];
    for (const [key, adapter] of nextBindings) {
      if (this.bindings.get(key) !== adapter) addedEntries.push([key, adapter]);
    }
    this.bindingGeneration += 1;
    this.bindings.clear();
    for (const [key, adapter] of nextBindings) this.bindings.set(key, adapter);
    this.roots.clear();
    for (const [key, root] of nextRoots) this.roots.set(key, root);
    this.labels.clear();
    for (const [agent, label] of nextLabels) this.labels.set(agent, label);
    this.ownership.syncBindings();
    this.observeScopes.clear();
    this.visibilityExcluded.clear();
    if (
      addedEntries.some(
        ([, adapter]) =>
          typeof adapter.externalSessionOwnership === 'function' ||
          typeof adapter.nativeSessionRef === 'function',
      )
    ) {
      this.ownershipInitialization = undefined;
    }
    for (const observer of this.activeObservers) {
      if (observer.closed) continue;
      for (const key of removedKeys) {
        observer.stops.get(key)?.();
        observer.stops.delete(key);
      }
      for (const [key, adapter] of addedEntries) {
        observer.stops.get(key)?.();
        observer.stops.delete(key);
        void this.subscribeObserverAdapter(observer, key, adapter);
      }
    }
  }

  private async subscribeObserverAdapter(
    observer: {
      onChange: (id: string, change: NativeChange) => void;
      onError: (agent: Agent, error: unknown, sessionId?: string) => void;
      stops: Map<string, () => void>;
      closed: boolean;
    },
    source: string,
    adapter: Adapter,
  ): Promise<void> {
    const generation = this.bindingGeneration;
    try {
      const stop = await adapter.observe?.((change) => {
        if (
          observer.closed ||
          this.bindings.get(source) !== adapter ||
          !nativeIdPattern.test(change.nativeId)
        ) {
          return;
        }
        const id = source + '.' + change.nativeId;
        if (!this.ownershipEnabled || typeof adapter.nativeSessionRef !== 'function') {
          observer.onChange(id, change);
          return;
        }
        this.observeScopes.dispatchChange({
          id,
          change,
          generation: () => this.ownership.generation,
          isVisible: (scope) => this.visibleRecord(scope.id, scope.cwd),
          authorize: async (markGeneration) => {
            const { session } = await this.authorize(id, false, markGeneration);
            return { id, cwd: session.cwd, agent: adapter.agent };
          },
          onVisible: observer.onChange,
          onError: (error) => observer.onError(adapter.agent, error, id),
        });
      });
      if (
        observer.closed ||
        this.bindings.get(source) !== adapter ||
        this.bindingGeneration !== generation
      ) {
        stop?.();
      } else if (stop) {
        observer.stops.set(source, stop);
      }
    } catch (error) {
      if (!observer.closed && this.bindings.get(source) === adapter) {
        observer.onError(adapter.agent, error);
      }
    }
  }

  /** Load persisted ownership facts without blocking daemon startup on external runtime scans. */
  loadOwnershipLedger(): Promise<void> {
    if (!this.ownershipEnabled) return Promise.resolve();
    return this.ownership.registry.initialize();
  }

  /** Cold identity inventory completes before any directory or observer is exposed. */
  initializeOwnership(): Promise<void> {
    if (!this.ownershipEnabled) return Promise.resolve();
    const hasOwnershipParticipant = [...this.bindings.values()].some(
      (adapter) =>
        typeof adapter.externalSessionOwnership === 'function' ||
        typeof adapter.nativeSessionRef === 'function',
    );
    if (!hasOwnershipParticipant)
      return (this.ownershipInitialization ??= this.ownership.registry.initialize());
    if (!this.ownershipInitialization) {
      const pending = this.localList('indexed').then(
        () => undefined,
        (error) => {
          if (this.ownershipInitialization === pending) this.ownershipInitialization = undefined;
          throw error;
        },
      );
      this.ownershipInitialization = pending;
    }
    return this.ownershipInitialization;
  }

  get ownershipGeneration() {
    return this.ownership.generation;
  }

  /** Monotonic revision incremented whenever live adapter bindings are replaced via `syncBindings()`. */
  get bindingRevision() {
    return this.bindingGeneration;
  }

  refreshOwnershipLedger() {
    return this.ownership.refreshLedger();
  }

  get agents(): Agent[] {
    return [...new Set([...this.bindings.values()].map((a) => a.agent))];
  }

  /** Public quota-only capability projection, without mutable adapters or profile paths. */
  quotaBindings(): readonly QuotaBinding[] {
    return [...this.bindings].map(([sourceBindingId, adapter]) =>
      createQuotaBinding(sourceBindingId, adapter, this.roots.get(sourceBindingId)!.label),
    );
  }

  /** Resolve an existing public ID directly, including source visibility, without listing history. */
  async quotaBindingFor(sessionId: string): Promise<SessionQuotaBinding> {
    let target: Awaited<ReturnType<PierService['authorize']>>;
    try {
      target = await this.authorize(sessionId);
    } catch (error) {
      if (
        error instanceof PierError &&
        ['session_not_found', 'source_identity_mismatch'].includes(error.code)
      )
        throw new PierError(error.code, 'Quota source identity is unavailable', error.status);
      throw new PierError('source_unavailable', 'Quota attribution source is unavailable', 502);
    }
    const { adapter, nativeId } = target;
    const sourceBindingId = sessionId.slice(0, sessionId.lastIndexOf('.'));
    return {
      binding: createQuotaBinding(sourceBindingId, adapter, this.roots.get(sourceBindingId)!.label),
      nativeId,
    };
  }

  runtimeRoots() {
    return [...this.roots.values()].map((entry) => ({ ...entry }));
  }

  /** Latest issues produced by the most recent local catalog computation. */
  lastCatalogIssues(): readonly SourceIssue[] {
    return this.catalogIssueCache;
  }

  hasCompletedCatalogScan(): boolean {
    return this.catalogScanCompleted;
  }

  runtimeSources() {
    return this.agents.map((id) => {
      const entries = [...this.bindings.entries()].filter(([, adapter]) => adapter.agent === id);
      const matching = entries.map(([, adapter]) => adapter);
      const creators = entries.filter(([, adapter]) => adapter.create);
      const boundCwd = creators.length === 1 ? resolveAdapterBoundCwd(creators[0]![1]) : undefined;
      const supportsPierMcp = creators.length === 1 && adapterSupportsMcp(creators[0]![1]);
      const wireApis = [...new Set(matching.flatMap((a) => a.supportedWireApis ?? []))];
      const creatorTrustDomain =
        creators.length === 1
          ? (this.roots.get(creators[0]![0])?.trustDomain ?? creators[0]![1].trustDomain)
          : undefined;
      const entryTrustDomains = new Set(
        entries
          .map(([key, adapter]) => this.roots.get(key)?.trustDomain ?? adapter.trustDomain)
          .filter((domain): domain is TrustDomain => Boolean(domain)),
      );
      const trustDomain =
        creatorTrustDomain ??
        (entryTrustDomains.size === 1 ? [...entryTrustDomains][0] : undefined);
      return {
        id,
        label: agentName(id, this.labels.get(id)),
        canCreate: creators.length === 1,
        ...(creators.length === 1 && { sourceBindingId: creators[0]![0] }),
        ...(creators.length === 1 && creators[0]![1].createModels && { canListModels: true }),
        ...(supportsPierMcp && { supportsPierMcp: true }),
        ...(boundCwd && { boundCwd }),
        ...(trustDomain && { trustDomain }),
        ...(matching.some((adapter) => !!adapter.fork) && { canFork: true }),
        ...(wireApis.length > 0 && { supportedWireApis: wireApis }),
      };
    });
  }

  get sourceAgents() {
    return [...this.bindings].map(([prefix, { agent }]) => ({ prefix, agent }));
  }

  /** Explicitly connect a persistent `InputBindingLookup` store at server startup. */
  attachInputBindings(lookup: InputBindingLookup): void {
    this.inputBindings = lookup;
  }

  /** Point lookup for a session's Pier MCP access without reading the full catalog. */
  sessionMcpAccess(id: string): PierMcpAccess | undefined {
    const split = id.lastIndexOf('.');
    if (split <= 0) return undefined;
    const key = id.slice(0, split);
    const nativeId = id.slice(split + 1);
    const adapter = this.bindings.get(key);
    if (!adapter || !nativeIdPattern.test(nativeId)) return undefined;
    return adapterMcpAccess(adapter, nativeId);
  }

  /** Read the adapter's declared user-input causal identity capability without agent-name branching. */
  sessionInputIdentityCapability(id: string): InputIdentityCapability {
    const split = id.lastIndexOf('.');
    if (split <= 0) return 'unsupported';
    const key = id.slice(0, split);
    const nativeId = id.slice(split + 1);
    const adapter = this.bindings.get(key);
    if (!adapter || !nativeIdPattern.test(nativeId)) return 'unsupported';
    return adapter.inputIdentityCapability ?? 'unsupported';
  }

  private async projectBoundMessages(id: string, messages: readonly Message[]): Promise<Message[]> {
    if (!messages.length) return [];
    const loaded = this.inputBindings ? await this.inputBindings.listBySession(id) : [];
    const bindings =
      loaded.length && this.inputBindings
        ? await syncObservedNativeBindings(this.inputBindings, messages, loaded)
        : loaded;
    return bindings.length
      ? projectInputBindingsOntoMessages(messages, bindings)
      : deduplicateProjectedUserInputs(messages);
  }

  supportsNativeTurnDelivery(id: string): boolean {
    const split = id.lastIndexOf('.');
    if (split <= 0) return false;
    const key = id.slice(0, split);
    const nativeId = id.slice(split + 1);
    if (!nativeIdPattern.test(nativeId)) return false;
    return this.bindings.get(key)?.supportsTurnDelivery === true;
  }

  private target(id: string) {
    const split = id.lastIndexOf('.');
    const key = id.slice(0, split);
    const nativeId = id.slice(split + 1);
    const adapter = this.bindings.get(key);
    if (!adapter || !nativeIdPattern.test(nativeId)) return notFound();
    return { adapter, nativeId };
  }

  private summary(id: string, adapter: Adapter, session: NativeSession): Session {
    if (!nativeIdPattern.test(session.nativeId))
      throw new PierError('invalid_native_id', '来源返回了无效会话身份', 502);
    const pierMcp = adapterMcpAccess(adapter, session.nativeId);
    const assignedProvider = adapter.sessionProvider?.(session.nativeId);
    const provider =
      assignedProvider && assignedProvider !== nativeProviderId ? assignedProvider : undefined;
    const label = this.labels.get(adapter.agent);
    const nativeGroups = normalizeNativeGroups(session.nativeGroups);
    const { nativeGroups: _rawGroups, ...rest } = session;
    const sanitizedTitle = sanitizeDefaultSessionTitle(rest.title);
    return {
      ...rest,
      title: sanitizedTitle,
      ...(nativeGroups && { nativeGroups }),
      agent: adapter.agent,
      ...(label && { agentLabel: label }),
      id,
      activity: applyActivityTransientNotice(session.activity ?? { state: 'unknown' }),
      ...(pierMcp && { pierMcp }),
      ...(provider && { provider }),
    };
  }

  list(): Promise<SessionList> {
    return this.localList();
  }

  /** Combine a published local directory with host-owned sources, if any. */
  mergeCatalog(local: SessionList): SessionList {
    return local;
  }

  /** The originating machine's native sources plus IDs explicitly filtered out by visibility/ownership. */
  async localCatalogScan(
    scan: CatalogScan = 'reconcile',
  ): Promise<{ list: SessionList; excludedIds: ReadonlySet<string> }> {
    const scanStartRevision = this.observeScopes.currentRevision();
    const { list, excludedIds } = await collectLocalSessionCatalog(
      this.bindings,
      this.visible,
      (id, adapter, session) => this.summary(id, adapter, session),
      this.ownership,
      scan,
      this.catalogSourceTimeoutMs,
    );
    if (this.startupIssues.length) list.issues.push(...this.startupIssues);
    const mergedExcluded = new Set(excludedIds);
    for (const id of this.visibilityExcluded) mergedExcluded.add(id);
    this.visibilityExcluded.clear();
    const generation = this.ownership.generation;
    for (const session of list.sessions) {
      mergedExcluded.delete(session.id);
      this.observeScopes.rememberIfUnchangedSince(
        { id: session.id, cwd: session.cwd, agent: session.agent },
        generation,
        scanStartRevision,
      );
    }
    for (const id of mergedExcluded) {
      this.observeScopes.forget(id);
    }
    this.catalogIssueCache = list.issues;
    this.catalogScanCompleted = true;
    return { list, excludedIds: mergedExcluded };
  }

  hasPendingVisibilityExclusion(id: string): boolean {
    return this.visibilityExcluded.has(id);
  }

  /** The originating machine's native sources, excluding any federated devices. */
  async localList(scan: CatalogScan = 'reconcile'): Promise<SessionList> {
    return (await this.localCatalogScan(scan)).list;
  }

  /** Capture a point-in-time visibility and ownership fence for an asynchronous read/lookup. */
  captureVisibilityFence(id: string): SessionVisibilityFence {
    return {
      sessionId: id,
      scopeToken: this.observeScopes.token(id),
      positiveSeq: this.observeScopes.currentPositiveSeq(),
      ownershipGeneration: this.ownership.generation,
      scanRevision: this.observeScopes.currentRevision(),
    };
  }

  /** Verify that no visibility exclusion or ownership generation shift invalidated `fence`. */
  isVisibilityFenceValid(fence: SessionVisibilityFence, sessionId: string, cwd: string): boolean {
    if (fence.sessionId !== sessionId) return false;
    if (this.observeScopes.token(sessionId) !== fence.scopeToken) return false;
    if (this.ownership.generation !== fence.ownershipGeneration) return false;
    if (this.visibilityExcluded.has(sessionId)) return false;
    return this.visibleRecord(sessionId, cwd);
  }

  /**
   * Look up and authorize a single local session summary by public ID without scanning `list()`,
   * distinguishing confirmed exclusions from concurrent fence staleness and transient misses.
   */
  async lookupSessionSummaryStatus(id: string): Promise<SessionSummaryLookupResult> {
    const fence = this.captureVisibilityFence(id);
    let target: ReturnType<PierService['target']>;
    try {
      target = this.target(id);
    } catch {
      return { status: 'missing' };
    }
    const { adapter, nativeId } = target;
    let full: NativeSession;
    try {
      full = await adapter.lookup(nativeId);
    } catch {
      return { status: 'missing' };
    }
    if (full.nativeId !== nativeId)
      throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
    if (!this.visible(full)) {
      if (
        this.observeScopes.invalidateAndRememberFailure(
          id,
          this.ownership.generation,
          fence.scopeToken,
          fence.positiveSeq,
        )
      ) {
        this.visibilityExcluded.add(id);
      }
      return { status: 'excluded' };
    }
    if (this.visibilityExcluded.has(id)) return { status: 'excluded' };
    if (
      this.ownership.generation !== fence.ownershipGeneration ||
      this.observeScopes.token(id) !== fence.scopeToken
    ) {
      return { status: 'stale' };
    }
    try {
      await this.ownership.authorize(id, adapter, full, false);
    } catch (error) {
      if (error instanceof PierError && error.code === 'session_not_found') {
        return { status: 'excluded' };
      }
      throw error;
    }
    if (this.ownershipEnabled) {
      await this.ownership.published([id]);
      if (!this.ownership.visible(id)) return { status: 'excluded' };
    }
    if (!this.visible(full) || this.visibilityExcluded.has(id)) {
      return { status: 'excluded' };
    }
    if (this.observeScopes.token(id) !== fence.scopeToken) {
      return { status: 'stale' };
    }
    const remembered = this.observeScopes.rememberIfUnchangedSince(
      { id, cwd: full.cwd, agent: adapter.agent },
      this.ownership.generation,
      fence.scanRevision,
    );
    if (!remembered) return { status: 'stale' };
    this.visibilityExcluded.delete(id);
    return { status: 'found', session: this.summary(id, adapter, full) };
  }

  /** Look up and authorize a single local session summary by public ID without scanning `list()`. */
  async lookupSessionSummary(id: string): Promise<Session | undefined> {
    const result = await this.lookupSessionSummaryStatus(id);
    return result.status === 'found' ? result.session : undefined;
  }

  /** Resolve a single native session directly by nativeId or adapter hint without scanning `list()`. */
  resolveSession(input: ResolveNativeSessionParams): Promise<Session> {
    return resolveNativeSessionFromBindings(input, {
      bindings: this.bindings,
      visible: this.visible,
      ownership: this.ownership,
      summary: (id, adapter, session) => this.summary(id, adapter, session),
      onVisibleResolved: (id, cwd, agent) => {
        this.visibilityExcluded.delete(id);
        this.observeScopes.remember({ id, cwd, agent }, this.ownership.generation);
      },
      onVisibilityExcluded: (id) => {
        this.observeScopes.forget(id);
        this.visibilityExcluded.add(id);
      },
    });
  }

  async authorize(
    id: string,
    write = false,
    onOwnershipEvaluated?: (generation: number | undefined) => void,
  ) {
    const scopeToken = this.observeScopes.token(id);
    const positiveSeq = this.observeScopes.currentPositiveSeq();
    const target = this.target(id);
    const { adapter, nativeId } = target;
    const session = adapter.locate
      ? await adapter.locate(nativeId)
      : await adapter.lookup(nativeId);
    if (session.nativeId !== target.nativeId)
      throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
    if (!this.visible(session)) {
      if (
        this.observeScopes.invalidateAndRememberFailure(
          id,
          this.ownership.generation,
          scopeToken,
          positiveSeq,
        )
      ) {
        this.visibilityExcluded.add(id);
      }
      return notFound();
    }
    try {
      await this.ownership.authorize(id, adapter, session, write);
    } catch (error) {
      onOwnershipEvaluated?.(this.ownership.generation);
      throw error;
    }
    onOwnershipEvaluated?.(this.ownership.generation);
    this.visibilityExcluded.delete(id);
    this.observeScopes.remember(
      { id, cwd: session.cwd, agent: adapter.agent },
      this.ownership.generation,
      scopeToken,
    );
    return { ...target, session };
  }

  /** Resolve `{ id, cwd, agent }` for high-frequency read-only streaming updates without per-delta lookup storms. */
  resolveObservedScope(id: string): Promise<ObservedScope> {
    return this.observeScopes.resolve(
      id,
      () => this.ownership.generation,
      async () => {
        const { session, adapter } = await this.authorize(id);
        return { id, cwd: session.cwd, agent: adapter.agent };
      },
    );
  }

  visibleRecord(id: string, cwd: string) {
    return (
      this.bindings.has(id.slice(0, id.lastIndexOf('.'))) &&
      this.visible({ cwd }) &&
      this.ownership.visible(id)
    );
  }

  /**
   * True when a previously stored session is proven revoked by binding, directory visibility,
   * or verified ownership (distinguished from cold-start unverified identities omitted by an indexed scan).
   */
  revokedRecord(id: string, cwd: string) {
    return (
      !this.bindings.has(id.slice(0, id.lastIndexOf('.'))) ||
      !this.visible({ cwd }) ||
      this.ownership.excluded(id)
    );
  }

  async observe(
    onChange: (id: string, change: NativeChange) => void,
    onError: (agent: Agent, error: unknown, sessionId?: string) => void,
  ) {
    const observer = {
      onChange,
      onError,
      stops: new Map<string, () => void>(),
      closed: false,
    };
    this.activeObservers.add(observer);
    await Promise.all(
      [...this.bindings].map(([source, adapter]) =>
        this.subscribeObserverAdapter(observer, source, adapter),
      ),
    );
    return () => {
      observer.closed = true;
      this.activeObservers.delete(observer);
      for (const stop of observer.stops.values()) stop();
      observer.stops.clear();
    };
  }

  authorizeRecord(id: string, cwd: string) {
    this.target(id);
    if (!this.visible({ cwd })) return notFound();
    this.ownership.assertRecord(id);
  }

  authorizeDirectory(cwd: string) {
    if (!isAbsolute(cwd))
      throw new PierError('invalid_directory', '请输入工作目录的绝对路径。', 400);
    let directory: string;
    try {
      directory = realpathSync(cwd);
      if (!statSync(directory).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new PierError('invalid_directory', '工作目录不存在或不可访问。', 400);
    }
    if (!this.visible({ cwd: directory })) return notFound();
  }

  async read(id: string, options?: DetailReadOptions): Promise<Detail> {
    if (options?.recentTurns !== undefined) checkHistoryTurns(options.recentTurns);
    // Defense in depth: even though `DetailReadOptions` excludes maintenance hints at
    // compile time, strip anything outside the public whitelist at runtime so JS or
    // cast callers can never forward `bypassCache` / `proseOnly`.
    const publicOptions: DetailReadOptions | undefined = options
      ? {
          ...(options.recentTurns !== undefined && { recentTurns: options.recentTurns }),
          ...(options.toolBodies !== undefined && { toolBodies: options.toolBodies }),
        }
      : undefined;
    return this.readLocalDetail(id, publicOptions);
  }

  /**
   * Trusted in-process local bounded read (up to 200 turns) for daemon maintenance tasks
   * such as full-text search backfill. Never exposed on HTTP, MCP, device-wire, or plugin APIs.
   */
  async readBoundedLocal(
    id: string,
    options: AdapterDetailReadOptions & { recentTurns: number },
  ): Promise<Detail> {
    checkLocalBoundedTurns(options.recentTurns);
    const boundedOptions: AdapterDetailReadOptions = {
      recentTurns: options.recentTurns,
      ...(options.toolBodies !== undefined && { toolBodies: options.toolBodies }),
      ...(options.bypassCache !== undefined && { bypassCache: options.bypassCache }),
      ...(options.proseOnly !== undefined && { proseOnly: options.proseOnly }),
    };
    return this.readLocalDetail(id, boundedOptions);
  }

  private async readLocalDetail(id: string, options?: AdapterDetailReadOptions): Promise<Detail> {
    const { adapter, nativeId } = await this.authorize(id);
    let detail = await mcpScope.run({ nativeId, sessionId: id }, () =>
      options ? adapter.read(nativeId, options) : adapter.read(nativeId),
    );
    // Standalone provisional user turns appended at the tail consume `recentTurns` slots on
    // windowed reads, evicting earlier committed replies and hiding the committed turns needed
    // to retire stale provisional rows. Expand once within `historyLimits.maxTurns`.
    if (
      options?.recentTurns !== undefined &&
      options.recentTurns < historyLimits.maxTurns &&
      detail.history?.before
    ) {
      const provisionalTurns = countProvisionalOnlyTurns(detail.messages);
      if (provisionalTurns > 0) {
        const expandedTurns = Math.min(
          historyLimits.maxTurns,
          provisionalTurns >= options.recentTurns
            ? Math.max(options.recentTurns * 4, options.recentTurns + provisionalTurns * 3)
            : options.recentTurns + provisionalTurns * 3,
        );
        if (expandedTurns > options.recentTurns) {
          detail = await mcpScope.run({ nativeId, sessionId: id }, () =>
            adapter.read(nativeId, { ...options, recentTurns: expandedTurns }),
          );
        }
      }
    }
    const scoped = this.scopedDetail(id, adapter, nativeId, detail);
    const rawMessages = scoped.messages;
    const projectedMessages = await this.projectBoundMessages(id, rawMessages);
    const reconciled =
      projectedMessages !== rawMessages
        ? reconcileProjectedDetailMetadata(scoped, rawMessages, projectedMessages)
        : scoped;
    // Windowed sources own this projection. Never walk older pages on a bounded read.
    // Prose-only maintenance reads skip tool/plan parsing and never need `latestPlan`.
    if (!options?.proseOnly && !reconciled.latestPlan && !reconciled.history?.before) {
      const plan = selectLatestPlan(reconciled.messages);
      if (plan) reconciled.latestPlan = plan;
    }
    return reconciled;
  }

  async readObserved(id: string, request: HistoryObservationRequest) {
    const { adapter, nativeId } = await this.authorize(id);
    const observation: NativeObservation = await mcpScope.run(
      { nativeId, sessionId: id },
      async () =>
        adapter.readObserved
          ? adapter.readObserved(nativeId, request)
          : { detail: await adapter.read(nativeId) },
    );
    const scoped = this.scopedDetail(id, adapter, nativeId, observation.detail);
    const rawMessages = scoped.messages;
    const projectedMessages = await this.projectBoundMessages(id, rawMessages);
    const reconciled =
      projectedMessages !== rawMessages
        ? reconcileProjectedDetailMetadata(scoped, rawMessages, projectedMessages)
        : scoped;
    return { ...observation, detail: reconciled };
  }

  private scopedDetail(
    id: string,
    adapter: Adapter,
    nativeId: string,
    detail: NativeDetail,
  ): Detail {
    if (detail.session.nativeId !== nativeId)
      throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
    if (!this.visible(detail.session)) return notFound();
    detail = this.ownership.detail(id, detail);
    const scoped = attachScopedDetailFailure(detail, this.summary(id, adapter, detail.session));
    const readOnlyForkable =
      detail.access.mode === 'read-only' &&
      (detail.access.reasonCode === 'session_in_use' ||
        (!detail.access.reasonCode &&
          (scoped.session.activity.state === 'running' ||
            scoped.session.activity.state === 'waiting-approval' ||
            scoped.session.activity.state === 'waiting-input' ||
            scoped.session.activity.state === 'failed')));
    return {
      ...scoped,
      acceptsImages:
        adapter.supportsImageInput === true &&
        (detail.access.mode === 'reply' || !!detail.steerableTurnId || !!detail.queueableTurnId),
      ...(scoped.session.provider && { provider: scoped.session.provider }),
      canFork:
        !!adapter.fork &&
        detail.canFork !== false &&
        (detail.access.mode === 'reply' || detail.canFork === true || readOnlyForkable),
      ...(adapter.forkRequiresPrompt && { forkRequiresPrompt: true }),
    };
  }

  async readHistory(id: string, options: SessionHistoryRequest): Promise<HistoryPage> {
    checkHistoryTurns(options.turns);
    const hasBefore = typeof options.before === 'string' && options.before.length > 0;
    const hasAroundTurn = typeof options.aroundTurn === 'string' && options.aroundTurn.length > 0;
    if (hasBefore === hasAroundTurn)
      throw new PierError('invalid_request', '请提供单一的历史游标或目标轮次。', 400);
    if (hasBefore && options.before!.length > historyLimits.cursorLength)
      throw new PierError('invalid_request', '历史游标无效。', 400);
    if (hasAroundTurn && options.aroundTurn!.length > AROUND_TURN_MAX_LENGTH)
      throw new PierError('invalid_request', '目标轮次标识无效。', 400);
    const { adapter, nativeId } = await this.authorize(id);
    if (hasAroundTurn) {
      return readSessionHistoryAroundTurn({
        sessionId: id,
        nativeId,
        adapter,
        aroundTurn: options.aroundTurn!,
        turns: options.turns,
        toolBodies: options.toolBodies,
        assertVisible: (source) => {
          if (source.nativeId !== nativeId)
            throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
          if (!this.visible(source)) return notFound();
        },
        projectMessages: (messages) => this.projectBoundMessages(id, messages),
        runScoped: (fn) => mcpScope.run({ nativeId, sessionId: id }, fn),
        anchorIndex: this.promptAnchors,
      });
    }
    if (!adapter.readHistory)
      throw new PierError('history_unavailable', '此来源不提供历史分页。', 409);
    const { source, ...page } = await mcpScope.run({ nativeId, sessionId: id }, () =>
      adapter.readHistory!(nativeId, {
        before: options.before!,
        turns: options.turns,
        ...(options.toolBodies && { toolBodies: options.toolBodies }),
      }),
    );
    if (source.nativeId !== nativeId)
      throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
    if (!this.visible(source)) return notFound();
    const projectedMessages = await this.projectBoundMessages(id, page.messages);
    return { ...page, messages: projectedMessages, sessionId: id };
  }

  async readPrompts(id: string): Promise<SessionPromptsResponse> {
    const { adapter, nativeId } = await this.authorize(id);
    return collectSessionPromptsFromAdapter({
      sessionId: id,
      nativeId,
      adapter,
      assertVisible: (source) => {
        if (source.nativeId !== nativeId)
          throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
        if (!this.visible(source)) return notFound();
      },
      projectMessages: (messages) => this.projectBoundMessages(id, messages),
      runScoped: (fn) => mcpScope.run({ nativeId, sessionId: id }, fn),
      anchorIndex: this.promptAnchors,
    });
  }
  async readToolBody(id: string, ref: ToolBodyRef) {
    const { adapter, nativeId } = await this.authorize(id);
    if (!adapter.readToolBody)
      throw new PierError('tool_body_unavailable', '此来源没有可加载的工具详情。', 404);
    const { source, body } = await mcpScope.run({ nativeId, sessionId: id }, () =>
      adapter.readToolBody!(nativeId, ref),
    );
    if (source.nativeId !== nativeId)
      throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
    if (!this.visible(source)) return notFound();
    return body;
  }

  async readHtml(id: string, key: string) {
    const { adapter, nativeId } = await this.authorize(id);
    if (!adapter.readHtml || !/^[a-f0-9]{64}$/.test(key))
      throw new PierError('visualization_unavailable', '这段会话中没有该可视化。', 404);
    return adapter.readHtml(nativeId, key);
  }

  async readImage(id: string, key: string, _options?: { signal?: AbortSignal }) {
    const { adapter, nativeId } = await this.authorize(id);
    if (!/^[a-f0-9]{64}$/.test(key))
      throw new PierError('image_unavailable', '这段会话中没有该图片。', 404);
    if (this.inputBindings?.resolveReadableAsset) {
      const controlled = await this.inputBindings.resolveReadableAsset(id, key);
      if (controlled) return controlled;
    }
    if (!adapter.readImage) throw new PierError('image_unavailable', '这段会话中没有该图片。', 404);
    return mcpScope.run({ nativeId, sessionId: id }, () => adapter.readImage!(nativeId, key));
  }

  async readArtifact(id: string, filePath: string): Promise<SessionArtifact> {
    const { adapter, nativeId } = await this.authorize(id);
    const normalizedRequested = normalizeArtifactPathInput(filePath);
    const detail = await mcpScope.run({ nativeId, sessionId: id }, () => adapter.read(nativeId));
    if (detail.session.nativeId !== nativeId)
      throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
    if (!this.visible(detail.session)) return notFound();
    const messages = [...detail.messages];
    const headRefs = extractSessionArtifactReferences(messages);
    // Fast-path: when the requested artifact is already directly referenced in the
    // recent head window (or is a raster image embedded in a head-referenced Markdown doc),
    // avoid scanning up to 25 historical transcript pages.
    if (headRefs.includes(normalizedRequested)) {
      return readSessionArtifactFile(filePath, headRefs);
    }
    if (
      classifyArtifactMetadata(normalizedRequested).kind === 'image' &&
      headRefs.some((ref) => classifyArtifactMetadata(ref).kind === 'markdown')
    ) {
      try {
        return await readSessionArtifactFile(filePath, headRefs);
      } catch (err) {
        if (!(err instanceof PierError && err.code === 'artifact_not_referenced')) throw err;
      }
    }
    let before = detail.history?.before;
    const maxPages = 25;
    let pages = 0;
    while (before && adapter.readHistory && pages < maxPages) {
      pages += 1;
      const cursor: string = before;
      const page = await mcpScope.run({ nativeId, sessionId: id }, () =>
        adapter.readHistory!(nativeId, { before: cursor, turns: historyLimits.maxTurns }),
      );
      if (page.source.nativeId !== nativeId)
        throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
      if (!this.visible(page.source)) return notFound();
      messages.push(...page.messages);
      const nextBefore = page.history?.before;
      if (!nextBefore || nextBefore === before) break;
      before = nextBefore;
    }
    const referencedPaths = extractSessionArtifactReferences(messages);
    return readSessionArtifactFile(filePath, referencedPaths);
  }

  async replyModels(id: string, options: ModelCatalogOptions = {}) {
    const { adapter, nativeId, session } = await this.authorize(id, true);
    const list = adapter.replyModels?.bind(adapter);
    if (!list)
      throw new PierError('reply_settings_unavailable', '此来源由原生客户端管理模型设置。', 409);
    const load = () => list(nativeId, { refresh: options.refresh });
    if (!options.catalog) return load();
    const revision =
      'updatedAt' in session && typeof session.updatedAt === 'string' ? session.updatedAt : '';
    const providerId = adapter.sessionProvider?.(nativeId) ?? nativeProviderId;
    return options.catalog([adapter.agent, providerId, id], load, revision);
  }

  async permissionModes(agent: Agent) {
    const sources = [...this.bindings.values()].filter((adapter) => adapter.agent === agent);
    if (sources.length !== 1) throw new PierError('source_unavailable', '无法确定原生来源。', 409);
    return resolveAdapterPermissionModes(sources[0], undefined, this.labels.get(agent));
  }

  async sessionPermissionModes(id: string) {
    const { adapter, nativeId } = await this.authorize(id);
    return resolveAdapterPermissionModes(adapter, nativeId, this.labels.get(adapter.agent));
  }

  private readonly permissionModeQueues = new Map<string, Promise<void>>();

  private async serializeSessionPermission<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.permissionModeQueues.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.permissionModeQueues.set(id, tail);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.permissionModeQueues.get(id) === tail) {
        this.permissionModeQueues.delete(id);
      }
    }
  }

  /** Apply a permission tier to a live session; serialized per session so earlier calls never overwrite later ones. */
  async setSessionPermissionMode(
    id: string,
    mode: string,
    options?: { signal?: AbortSignal; beforeApply?: () => Promise<void> | void },
  ) {
    return this.serializeSessionPermission(id, async () => {
      if (options?.signal?.aborted) {
        throw new PierError(
          'permission_conflict',
          '权限切换请求已取消或连接已断开，请刷新后重试。',
          409,
        );
      }
      const { adapter, nativeId } = await this.authorize(id, true);
      const modes = await resolveAdapterPermissionModes(
        adapter,
        nativeId,
        this.labels.get(adapter.agent),
      );
      if (!modes.some((item) => item.id === mode))
        throw new PierError('permission_mode_unavailable', '该来源不支持此权限模式。', 409);
      if (!adapter.setPermissionMode)
        throw new PierError(
          'permission_mode_unavailable',
          '该来源不支持在会话进行中切换权限模式。',
          409,
        );
      if (options?.signal?.aborted) {
        throw new PierError(
          'permission_conflict',
          '权限切换请求已取消或连接已断开，请刷新后重试。',
          409,
        );
      }
      if (options?.beforeApply) {
        await options.beforeApply();
        if (options?.signal?.aborted) {
          throw new PierError(
            'permission_conflict',
            '权限切换请求已取消或连接已断开，请刷新后重试。',
            409,
          );
        }
      }
      const result = await adapter.setPermissionMode(nativeId, mode);
      return { permissionMode: result.permissionMode };
    });
  }

  private async creationDirectory(cwd: string) {
    if (!isAbsolute(cwd))
      throw new PierError('invalid_directory', '请输入工作目录的绝对路径。', 400);
    let directory: string;
    try {
      directory = await realpath(cwd);
      if (!(await stat(directory)).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new PierError('invalid_directory', '工作目录不存在或不可访问。', 400);
    }
    if (!this.visible({ cwd: directory })) return notFound();
    return directory;
  }

  async createModels(agent: Agent, cwd?: string, options: ModelCatalogOptions = {}) {
    const sources = [...this.bindings].filter(
      ([, adapter]) => adapter.agent === agent && adapter.create,
    );
    if (sources.length !== 1)
      throw new PierError('create_unavailable', '当前来源无法确定新会话的创建位置。', 409);
    const [source, adapter] = sources[0];
    const list = adapter.createModels?.bind(adapter);
    if (!list)
      throw new PierError('reply_settings_unavailable', '此来源由原生客户端管理模型设置。', 409);
    const directory =
      cwd !== undefined
        ? await this.creationDirectory(cwd)
        : await defaultModelDiscoveryDirectory(this.discoveryRoots, (directory) =>
            this.visible({ cwd: directory }),
          );
    const load = () => list(directory, { refresh: options.refresh });
    return options.catalog ? options.catalog([source, directory], load) : load();
  }

  async prepareCreate(
    agent: Agent,
    cwd: string,
    requestId: string,
    text: string,
    images?: readonly ReplyImage[],
    settings?: ReplySettings,
    pierMcp?: PierMcpAccess,
  ) {
    let normalizedSettings = normalizeReplySettings(settings);
    const sources = [...this.bindings].filter(
      ([, adapter]) => adapter.agent === agent && adapter.create,
    );
    if (sources.length !== 1)
      throw new PierError('create_unavailable', '当前来源无法确定新会话的创建位置。', 409);
    const directory = await this.creationDirectory(cwd);
    const [source, adapter] = sources[0];
    if (images?.length && !adapter.supportsImageInput)
      throw new PierError('image_input_unavailable', '此来源不支持图片输入。', 409);
    if (pierMcp && !adapterSupportsMcp(adapter))
      throw new PierError('pier_mcp_unavailable', '此来源不支持在新会话中接入 Pier MCP。', 409);
    assertAdapterSupportsDisallowedTools(adapter, normalizedSettings);
    if (
      normalizedSettings?.provider &&
      normalizedSettings.provider !== nativeProviderId &&
      !adapter.supportedWireApis?.length
    )
      throw new PierError('provider_unavailable', '当前运行时暂不支持切换代理模型通道。', 409);
    normalizedSettings = await assertNativeReplySettingsAllowed({
      adapter,
      kind: 'create',
      settings: normalizedSettings,
      provider: normalizedSettings?.provider,
      cwd: directory,
    });
    return {
      cwd: directory,
      session: source + '.' + requestId,
      deliver: async (onStream?: (id: string, update: NativeStreamUpdate) => void) => {
        const label = this.labels.get(adapter.agent);
        await validatePermission(adapter, normalizedSettings?.permissionMode, undefined, label);
        if (
          (normalizedSettings?.model ||
            normalizedSettings?.effort ||
            normalizedSettings?.serviceTier) &&
          !adapter.createModels &&
          (!normalizedSettings?.provider || normalizedSettings.provider === nativeProviderId)
        )
          throw new PierError(
            'reply_settings_unavailable',
            '此来源由原生客户端管理模型设置。',
            409,
            undefined,
            {
              reason: 'managed',
              fields: [
                ...(normalizedSettings.model ? ['model'] : []),
                ...(normalizedSettings.effort ? ['effort'] : []),
                ...(normalizedSettings.serviceTier ? ['serviceTier'] : []),
              ],
              requested: normalizedSettings,
            },
          );
        let receipt;
        try {
          receipt = await mcpScope.run({ requestId }, () =>
            adapter.create!(directory, text, images, normalizedSettings, {
              requestId,
              ...(pierMcp && { pierMcp, dialogueMcp: pierMcp }),
              ...(onStream && {
                onStream: (nativeId: string, update: NativeStreamUpdate) => {
                  if (!nativeIdPattern.test(nativeId))
                    throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
                  onStream(source + '.' + nativeId, update);
                },
              }),
            }),
          );
        } catch (error) {
          const cliMissing = normalizeCliNotInstalledError(adapter.agent, error, label);
          if (cliMissing) throw cliMissing;
          throw error;
        }
        if (!nativeIdPattern.test(receipt.nativeId))
          throw new PierError('delivery_unknown', '原生客户端未返回有效的会话身份。', 502);
        if (this.ownershipEnabled) {
          await this.authorize(source + '.' + receipt.nativeId, true);
        }
        return { ...receipt, sessionId: source + '.' + receipt.nativeId };
      },
    };
  }

  creationCapabilities(agent: Agent) {
    const sources = [...this.bindings.values()].filter(
      (adapter) => adapter.agent === agent && adapter.create,
    );
    return { pierMcp: sources.length === 1 && adapterSupportsMcp(sources[0]) };
  }

  pierCreationSources() {
    return [...this.bindings]
      .filter(([, adapter]) => adapter.create && this.creationCapabilities(adapter.agent).pierMcp)
      .map(([source, { agent }]) => {
        const label = this.labels.get(agent);
        return { agent, source, ...(label && { label }) };
      });
  }

  async prepareFork(
    id: string,
    options: Omit<ForkAdapterOptions, 'onStream'> & { requestId: string },
  ) {
    const { adapter, nativeId, session } = await this.authorize(id, true);
    if (!adapter.fork) throw new PierError('fork_unavailable', '当前来源暂不支持 Fork 会话。', 409);
    const forkableDetail = await this.read(id, { recentTurns: 1, toolBodies: 'on-demand' });
    if (forkableDetail.canFork !== true)
      throw new PierError('fork_unavailable', '当前会话暂不支持 Fork。', 409);
    this.authorizeDirectory(forkableDetail.session.cwd);
    const source = id.slice(0, id.lastIndexOf('.'));
    const { text, images, settings, pierMcp, requestId } = options;
    let normalizedSettings = normalizeReplySettings(settings);
    if (images?.length && !adapter.supportsImageInput)
      throw new PierError('image_input_unavailable', '此来源不支持图片输入。', 409);
    if (pierMcp && !adapterSupportsMcp(adapter))
      throw new PierError('pier_mcp_unavailable', '此来源不支持在新会话中接入 Pier MCP。', 409);
    assertAdapterSupportsDisallowedTools(adapter, normalizedSettings);
    if (adapter.forkRequiresPrompt && !text?.trim() && !images?.length)
      throw new PierError('fork_prompt_required', '当前运行时 Fork 会话时需要提供首条消息。', 400);
    normalizedSettings = await assertNativeReplySettingsAllowed({
      adapter,
      kind: 'fork',
      settings: normalizedSettings,
      provider:
        normalizedSettings?.provider ??
        adapter.sessionProvider?.(nativeId) ??
        ('provider' in session && typeof session.provider === 'string'
          ? session.provider
          : undefined),
      cwd: session.cwd,
      nativeId,
    });
    return {
      cwd: session.cwd,
      agent: adapter.agent,
      session: source + '.' + requestId,
      deliver: async (onStream?: (sessionId: string, update: NativeStreamUpdate) => void) => {
        const label = this.labels.get(adapter.agent);
        await this.authorize(id, true);
        await validatePermission(adapter, normalizedSettings?.permissionMode, nativeId, label);
        this.ownership.assertRecord(id, true);
        let receipt;
        try {
          receipt = await mcpScope.run({ requestId }, () =>
            adapter.fork!(nativeId, {
              ...(text !== undefined && { text }),
              ...(images?.length && { images }),
              ...(normalizedSettings && { settings: normalizedSettings }),
              ...(pierMcp && { pierMcp, dialogueMcp: pierMcp }),
              requestId,
              ...(onStream && {
                onStream: (forkedNativeId: string, update: NativeStreamUpdate) => {
                  if (!nativeIdPattern.test(forkedNativeId))
                    throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
                  onStream(source + '.' + forkedNativeId, update);
                },
              }),
            }),
          );
        } catch (error) {
          const cliMissing = normalizeCliNotInstalledError(adapter.agent, error, label);
          if (cliMissing) throw cliMissing;
          throw error;
        }
        if (!nativeIdPattern.test(receipt.nativeId))
          throw new PierError('delivery_unknown', '原生客户端未返回有效的 Fork 会话身份。', 502);
        if (this.ownershipEnabled) {
          await this.authorize(source + '.' + receipt.nativeId, true);
        }
        return { ...receipt, sessionId: source + '.' + receipt.nativeId };
      },
    };
  }

  async prepareSend(
    id: string,
    text: string,
    images?: readonly ReplyImage[],
    settings?: ReplySettings,
    requestId?: string,
    delivery?: TurnDelivery,
    assets?: readonly ControlledAssetRef[],
  ) {
    let normalizedSettings = normalizeReplySettings(settings);
    const { adapter, nativeId, session } = await this.authorize(id, true);
    assertAdapterSupportsDisallowedTools(adapter, normalizedSettings);
    const currentProvider =
      adapter.sessionProvider?.(nativeId) ??
      ('provider' in session && typeof session.provider === 'string' && session.provider
        ? session.provider
        : nativeProviderId);
    if (normalizedSettings?.provider && normalizedSettings.provider !== currentProvider) {
      throw new PierError(
        'fork_required',
        '切换已有会话的模型通道需要 Fork 为新会话，请确认后执行 Fork。',
        409,
      );
    }
    if (!delivery) {
      normalizedSettings = await assertNativeReplySettingsAllowed({
        adapter,
        kind: 'send',
        settings: normalizedSettings,
        provider: currentProvider,
        nativeId,
      });
    }
    return {
      cwd: session.cwd,
      agent: adapter.agent,
      deliver: async (
        onStream?: (update: NativeStreamUpdate) => void,
        runtimeAssets?: readonly ControlledAssetRef[],
      ) => {
        const effectiveAssets = runtimeAssets ?? assets;
        await this.authorize(id, true);
        if (delivery && (!adapter.supportsTurnDelivery || !requestId || !delivery.turnId?.trim()))
          throw new PierError('delivery_unavailable', '当前来源不支持指定的投递方式。', 409);
        if (delivery && normalizedSettings)
          throw new PierError(
            'reply_settings_unavailable',
            '运行中发送不能更改本轮设置。',
            409,
            undefined,
            { reason: 'active_turn', fields: Object.keys(normalizedSettings) as string[] },
          );
        await validatePermission(
          adapter,
          normalizedSettings?.permissionMode,
          nativeId,
          this.labels.get(adapter.agent),
        );
        if (images?.length && !adapter.supportsImageInput)
          throw new PierError('image_input_unavailable', '此原生来源不支持图片续聊。', 409);
        if (
          (normalizedSettings?.model ||
            normalizedSettings?.effort ||
            normalizedSettings?.serviceTier) &&
          !adapter.replyModels &&
          currentProvider === nativeProviderId
        )
          throw new PierError(
            'reply_settings_unavailable',
            '此来源由原生客户端管理模型设置。',
            409,
            undefined,
            {
              reason: 'managed',
              fields: [
                ...(normalizedSettings.model ? ['model'] : []),
                ...(normalizedSettings.effort ? ['effort'] : []),
                ...(normalizedSettings.serviceTier ? ['serviceTier'] : []),
              ],
              requested: normalizedSettings,
            },
          );
        this.ownership.assertRecord(id, true);
        const receipt = await mcpScope.run({ nativeId, sessionId: id }, () =>
          requestId
            ? adapter.send(nativeId, text, images, normalizedSettings, {
                requestId,
                ...(delivery && { delivery }),
                ...(onStream && { onStream }),
                ...(effectiveAssets?.length && { assets: effectiveAssets }),
              })
            : normalizedSettings
              ? adapter.send(nativeId, text, images, normalizedSettings)
              : images?.length
                ? adapter.send(nativeId, text, images)
                : adapter.send(nativeId, text),
        );
        if (receipt.nativeId !== nativeId)
          throw new PierError('delivery_unknown', '原生回执未对应目标会话，请核对原会话', 502);
        return receipt;
      },
    };
  }

  async prepareInterrupt(id: string, turnId: string) {
    const { adapter, nativeId, session } = await this.authorize(id, true);
    return {
      cwd: session.cwd,
      deliver: async () => {
        await this.authorize(id, true);
        if (!adapter.interrupt)
          throw new PierError('interrupt_unavailable', '此来源无法中断原生轮次。', 409);
        await adapter.interrupt(nativeId, turnId);
        return { nativeId, turnId };
      },
    };
  }

  async inspectApprovals(id: string) {
    const { adapter, nativeId } = await this.authorize(id);
    if (!adapter.inspectApprovals)
      throw new PierError('review_unavailable', '请在原客户端查看权限请求', 409);
    return adapter.inspectApprovals(nativeId);
  }

  async prepareDecision(id: string, key: string, decision: Decision) {
    const { adapter, nativeId, session } = await this.authorize(id, true);
    return {
      cwd: session.cwd,
      deliver: async () => {
        await this.authorize(id, true);
        if (!adapter.decideApproval)
          throw new PierError('review_unavailable', '请在原客户端处理权限请求', 409);
        await adapter.decideApproval(nativeId, key, decision);
        return { nativeId };
      },
    };
  }

  async prepareAnswer(id: string, response: QuestionResponse, requestId: string) {
    const { adapter, nativeId, session } = await this.authorize(id, true);
    return {
      cwd: session.cwd,
      deliver: async () => {
        await this.authorize(id, true);
        if (!adapter.answerQuestion)
          throw new PierError('question_unavailable', '请在原客户端回答此问题。', 409);
        await adapter.answerQuestion(nativeId, response, requestId);
        return { nativeId };
      },
    };
  }

  async close() {
    await Promise.all([...this.bindings.values()].map((a) => a.close?.()));
  }
}
