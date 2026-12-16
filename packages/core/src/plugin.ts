import type {
  Agent,
  AttentionItem,
  Detail,
  PermissionMode,
  ProviderProfile,
  Session,
  SessionArtifact,
  RuntimeSource,
  PierEvent,
  PierMcpAccess,
  Receipt,
  ReplySettings,
  SessionList,
} from './index.ts';
import type { CliExtensionContext } from './runtime.ts';
export const pluginProtocolVersion = 1;
export const pluginIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const pluginToolNamePattern = /^[a-z][a-z0-9_]{1,63}$/;
export const pluginSkillNamePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export type PierPluginCliContext = CliExtensionContext;
export type { CliExtensionContext };

export interface PierPluginSkillBundle {
  /** Standalone skill directory name; strictly matches /^[a-z0-9][a-z0-9-]{0,63}$/ and cannot be "ai-pier". */
  name: string;
  /** Description injected into the standalone SKILL.md YAML header. */
  description: string;
  /** Concise entry guide markdown body. */
  body: string | (() => string | Promise<string>);
  /** On-demand reference docs written under <skillRoot>/<name>/references/<relPath>. */
  references?: Readonly<Record<string, string | (() => string | Promise<string>)>>;
}

const pierPluginCliError = Symbol.for('ai-pier.plugin-cli-error.v1');

export interface PierPluginCliErrorOptions {
  exitCode?: number;
  recoverable?: boolean;
  hint?: string;
  details?: unknown;
  cause?: unknown;
}

export interface PierPluginCliErrorLike {
  code: string;
  message: string;
  exitCode?: number;
  recoverable?: boolean;
  hint?: string;
  details?: unknown;
}

/** Structured CLI error allowing plugins to preserve semantic exit codes and machine-readable diagnostics. */
export class PierPluginCliError extends Error implements PierPluginCliErrorLike {
  readonly [pierPluginCliError] = true;
  static [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && (value as PierPluginCliError)[pierPluginCliError] === true;
  }
  readonly code: string;
  readonly exitCode?: number;
  readonly recoverable?: boolean;
  readonly hint?: string;
  readonly details?: unknown;

  constructor(code: string, message: string, options?: PierPluginCliErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PierPluginCliError';
    this.code = code;
    if (options?.exitCode !== undefined) this.exitCode = options.exitCode;
    if (options?.recoverable !== undefined) this.recoverable = options.recoverable;
    if (options?.hint !== undefined) this.hint = options.hint;
    if (options?.details !== undefined) this.details = options.details;
  }
}

export function isPierPluginCliError(value: unknown): value is PierPluginCliErrorLike {
  if (value instanceof PierPluginCliError) return true;
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.code === 'string' &&
    candidate.code.length > 0 &&
    typeof candidate.exitCode === 'number'
  );
}
export interface PluginAgentToolDescriptor {
  name: string;
  title: string;
  description: string;
  access: PierMcpAccess;
  inputSchema: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}
export interface PluginAgentToolContext {
  access: PierMcpAccess;
  request(input: {
    method: 'POST' | 'PATCH' | 'GET' | 'PUT' | 'DELETE';
    url: string;
    payload?: object;
  }): Promise<object>;
}
export interface PluginAgentToolDefinition extends PluginAgentToolDescriptor {
  handler(args: Record<string, unknown>, ctx: PluginAgentToolContext): object | Promise<object>;
}
export interface PierPluginWebAsset {
  entryFile: string;
  cssFile?: string;
}
export interface PierPlugin {
  protocolVersion: typeof pluginProtocolVersion;
  id: string;
  name: string;
  version?: string;
  description?: string;
  server?(
    host: PierPluginServerHost,
  ): void | { close?(): void | Promise<void> } | Promise<void | { close?(): void | Promise<void> }>;
  cli?(context: PierPluginCliContext): void | Promise<void>;
  skill?: string | (() => string | Promise<string>);
  /** Lightweight summary appended to ai-pier/SKILL.md instead of full `skill` when provided. */
  skillSummary?: string;
  /** Standalone progressive skill bundles installed under <skillRoot>/<bundle.name>/. */
  skills?:
    | readonly PierPluginSkillBundle[]
    | (() => readonly PierPluginSkillBundle[] | Promise<readonly PierPluginSkillBundle[]>);
  web?: PierPluginWebAsset;
}
export interface PierPluginSummary extends Pick<
  PierPlugin,
  'id' | 'name' | 'version' | 'description'
> {
  capabilities: { routes: boolean; mcpTools: number; cli: boolean; web: boolean; skill: boolean };
  web?: { entryUrl: string; cssUrl?: string };
}
export interface PluginPrincipal {
  id: string;
  role: 'admin' | 'user';
  metadata?: Record<string, unknown>;
}
export type PluginResourceAction = 'read' | 'write' | 'manage';
export type PluginSessionAction = 'read' | 'reply' | 'manage' | 'mention';
export interface PluginRuntimeRoot {
  agent: Agent;
  label: string;
  sourcePrefix: string;
  rootDir: string;
  identityNamespace: Agent;
}
export interface PluginResourceDescriptor {
  type: string;
  id: string;
  ownerId?: string;
  scopeKey?: string;
}
export interface PluginRouteOptions {
  /**
   * Allow authenticated `role: 'user'` principals to reach this plugin's routes.
   * Plugins enabling this MUST enforce `host.authorizeResource(...)` on every resource operation.
   * Defaults to `false` (admin-only, fail-closed).
   */
  allowUserPrincipals?: boolean;
  /**
   * Optional plugin-scoped request authenticator (e.g. short-lived capability tokens).
   * Only consulted on routes registered by this plugin when standard Pier auth did not identify a caller.
   * Never grants access to Core routes or other plugins.
   */
  authenticateRequest?: (request: unknown) => boolean | Promise<boolean>;
}
export interface PluginAttentionContext {
  principal?: PluginPrincipal;
  sessionIds?: readonly string[];
  request?: unknown;
}
export type PluginAttentionProvider = (
  ctx: PluginAttentionContext,
) => Promise<AttentionItem[]> | AttentionItem[];
export interface PluginEventInput {
  type: string;
  resourceId?: string;
  sessionId?: string;
  ownerId?: string;
  payload?: Record<string, unknown>;
}
export interface PierPluginServerHost {
  readonly stateDir: string;
  readonly options: Readonly<Record<string, unknown>>;
  registerAgentTool(tool: PluginAgentToolDefinition): void;
  /** Mount extension HTTP routes inside the authenticated Pier /api scope. */
  registerRoutes(register: (api: unknown) => void, options?: PluginRouteOptions): void;
  /** Read the authenticated caller principal for a route request, if present. */
  getRequestPrincipal(request: unknown): PluginPrincipal | undefined;
  /**
   * Authorize a route request against a plugin-owned resource. The host automatically attaches `pluginId`.
   * Standalone/admin callers return `true`; `role: 'user'` callers pass when `resource.ownerId === principal.id`,
   * otherwise deferring to the Hub's `authorizeResource` policy (fail-closed when absent or false).
   */
  authorizeResource(
    request: unknown,
    action: PluginResourceAction,
    resource: PluginResourceDescriptor,
  ): Promise<boolean>;
  /** Authorize a route request against a specific session using the host's session ACL policy. */
  authorizeSession(
    request: unknown,
    action: PluginSessionAction,
    sessionId: string,
  ): Promise<boolean>;
  /** List sessions visible to the caller of `request` (filtered by principal ownership / ACL). */
  listSessionsForRequest(request: unknown): Promise<SessionList>;
  /** Read-only public metadata of configured and extension providers (zero secrets). */
  listProviders(): ProviderProfile[];
  /** Read-only profile root directories of loaded local runtime bindings. */
  listRuntimeRoots(): PluginRuntimeRoot[];
  /** Register an attention provider merged into the unified `GET /api/attention` feed. */
  registerAttentionProvider(provider: PluginAttentionProvider): void;
  /** Emit a plugin-scoped event (`plugin.<pluginId>.<type>`) to Hub webhooks and SSE listeners. */
  emitPluginEvent(event: PluginEventInput): void;
  /** Subscribe to Pier's durable native event stream (running/idle/approval/failed transitions). */
  onEvent(listener: (event: PierEvent, meta: { cwd: string }) => void): () => void;
  /** Notified when a human directly posts a message to a session (excludes automated callbacks and agent tools). */
  onHumanSend(listener: (sessionId: string) => void): () => void;
  /** Notified after a new native session is created (local or remote). */
  onSessionCreated(
    listener: (info: {
      sessionId: string;
      agent: Agent;
      cwd: string;
      deviceId?: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      pluginData?: Record<string, unknown>;
    }) => void | Promise<void>,
  ): () => void;
  /** Validate the plugin’s creation data before dispatch. Return unmodified text for unrelated sessions. */
  registerCreatePromptContributor(
    contributor: (input: {
      text: string;
      pierMcp?: PierMcpAccess;
      pluginData?: Record<string, unknown>;
      request?: unknown;
    }) => Promise<string> | string,
  ): void;
  /**
   * Optional opt-in prompt transformer invoked before dispatching a non-guest message to an existing session.
   * Extensions MUST keep non-participating sessions untouched and use onDelivered for idempotent one-time markers.
   */
  registerSendPromptContributor(
    contributor: (input: {
      sessionId: string;
      text: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      isHumanSend: boolean;
    }) =>
      | Promise<{ text: string; onDelivered?(): void | Promise<void> }>
      | { text: string; onDelivered?(): void | Promise<void> },
  ): void;
  /** Optional catalog revision bump so connected SSE clients refresh extension metadata cleanly. */
  notifyWorkspaceChange(): void;
  listSessions(): Promise<SessionList>;
  readSession(sessionId: string, recentTurns?: number): Promise<Detail>;
  /** Read the source-owned configuration for a new child without exposing transcript content. */
  readSessionConfiguration(
    sessionId: string,
  ): Promise<Pick<Detail, 'session' | 'provider' | 'replySelection'>>;
  /** Inspect creation capabilities (such as Pier MCP support) for a target runtime on local or remote device. */
  creationCapabilities(
    agent: Agent,
    deviceId?: string,
  ): Promise<{ pierMcp: boolean }> | { pierMcp: boolean };
  /** Inspect supported permission modes for a target runtime on local or remote device. */
  permissionModes(
    agent: Agent,
    deviceId?: string,
  ): Promise<readonly PermissionMode[]> | readonly PermissionMode[];
  /** Dispatch a system-originated callback message to a local or remote session without triggering human takeover. */
  sendSystemMessage(sessionId: string, text: string, requestId: string): Promise<Receipt>;
  /** Create a local or remote native session via Pier's standard creation pipeline. */
  createSession(input: {
    deviceId?: string;
    agent: Agent;
    cwd: string;
    text: string;
    requestId: string;
    pierMcp?: PierMcpAccess;
    settings?: ReplySettings;
    pluginData?: Record<string, unknown>;
    request?: unknown;
  }): Promise<Receipt>;
  log(
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ): void;
}

export interface PierWebState {
  sessions: readonly Session[];
  selectedSessionId?: string;
  devices: readonly { id: string; name: string; online: boolean }[];
  catalogRevision?: number;
  runtimes: readonly RuntimeSource[];
  dismissals?: Readonly<Record<string, string>>;
}
export interface SidebarSessionPill {
  label: string;
  tone?: 'neutral' | 'active' | 'warning' | 'danger' | 'muted';
  title?: string;
}
export type SidebarSessionActionIcon =
  | 'close'
  | 'check'
  | 'archive'
  | 'restore'
  | 'folder'
  | 'more'
  | 'star'
  | 'logout';
export interface SidebarSessionAction {
  label: string;
  title?: string;
  icon?: SidebarSessionActionIcon;
  testId?: string;
  onClick(): void;
}
export interface SidebarSessionMenuItem {
  id: string;
  label: string;
  description?: string;
  icon?: SidebarSessionActionIcon;
  indent?: number;
  tone?: 'default' | 'danger';
  disabled?: boolean;
  dividerBefore?: boolean;
  children?: readonly SidebarSessionMenuItem[];
  onSelect?(): void;
}
export interface SidebarSessionRowOptions {
  session: Session;
  pills?: readonly SidebarSessionPill[];
  indent?: number;
  muted?: boolean;
  subtitle?: string;
  subtitleTitle?: string;
  action?: SidebarSessionAction;
  quickAction?: SidebarSessionAction;
  menuItems?: readonly SidebarSessionMenuItem[];
}
export interface SidebarSessionRowHandle {
  update(options: SidebarSessionRowOptions): void;
  dispose(): void;
}
export interface PierSidePaneClient {
  request<T = unknown>(path: string, init?: RequestInit): Promise<T>;
  readArtifact?(
    sessionId: string,
    filePath: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionArtifact>;
}
export interface PierSidePaneContext {
  sessionId?: string;
  deviceId?: string;
  cwd?: string;
  client: PierSidePaneClient;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  isActive: boolean;
  close(): void;
}
export type PierSidePaneVisibilityContext = Pick<
  PierSidePaneContext,
  'sessionId' | 'deviceId' | 'cwd' | 'locale' | 'theme'
>;
export type PierSidePaneCleanup =
  | (() => void)
  | { update?(ctx: PierSidePaneContext): void; dispose?(): void }
  | void;
export interface PierSidePaneTabRegistration {
  id: string;
  title: string;
  icon?: string;
  order?: number;
  keepMounted?: boolean;
  isVisible?(ctx: PierSidePaneVisibilityContext): boolean;
  mount(container: HTMLElement, ctx: PierSidePaneContext): PierSidePaneCleanup;
}
export interface PierWorkspaceViewContext {
  client: PierSidePaneClient;
  locale: 'zh' | 'en';
  isEn: boolean;
  theme: 'light' | 'dark';
  isActive: boolean;
  selectSession(id: string): void;
  openSidePaneTab(tabId: string): void;
  navigateView(viewId: string): void;
}
export type PierWorkspaceViewCleanup =
  | (() => void)
  | { update?(ctx: PierWorkspaceViewContext): void; dispose?(): void }
  | void;
export interface PierWorkspaceViewRegistration {
  id: string;
  title: string | { zh: string; en: string };
  description?: string | { zh: string; en: string };
  icon?: string;
  order?: number;
  keepMounted?: boolean;
  mount(container: HTMLElement, ctx: PierWorkspaceViewContext): PierWorkspaceViewCleanup;
}
export interface PierWebSlotContexts {
  'sidebar.top': {
    sessions: readonly Session[];
    selectedSessionId?: string;
    search: string;
    triage: string;
    hasActiveFilter: boolean;
    isEn: boolean;
    grouped: boolean;
    dismissals?: Readonly<Record<string, string>>;
    dismissible: ReadonlySet<string>;
    dismiss(session: Session): void;
    mountSessionRow(
      container: HTMLElement,
      options: SidebarSessionRowOptions,
    ): SidebarSessionRowHandle;
  };
  'session.header.actions': { session: Session; isEn: boolean };
  'thread.top': {
    session: Session;
    locale: 'zh' | 'en';
    isEn: boolean;
    theme: 'light' | 'dark';
    canReply: boolean;
    sendMessage(text: string): Promise<void>;
  };
  'new-session.fields': {
    pluginData: Record<string, unknown>;
    setPluginData(value: unknown): void;
    busy: boolean;
    enableMcp(): void;
  };
  'workbench.sidePane': PierSidePaneContext;
  overlay: Record<string, never>;
}
export type PierWebSlot = keyof PierWebSlotContexts;
export type PierWebMount<C> = (
  container: HTMLElement,
  context: C,
) => void | { update?(context: C): void; dispose?(): void };
export interface BubblePresentation {
  text: string;
  pills?: Array<{ label: string; title?: string; tone?: string; sessionId?: string }>;
}
export interface MentionRank {
  score: number;
  label?: string;
  search?: string;
  highlight?: boolean;
}
export type MentionRanks = ReadonlyMap<string, MentionRank>;
export interface PierWebPluginHost {
  request<T>(path: string, init?: RequestInit): Promise<T>;
  getState(): PierWebState;
  subscribe(fn: () => void): () => void;
  selectSession(id: string): void;
  openNewSession(opts?: {
    pluginData?: Record<string, unknown>;
    titleHint?: string;
    enableMcp?: boolean;
  }): void;
  refreshCatalog(): void;
  invalidate(): void;
  registerSlot<K extends PierWebSlot>(
    name: K,
    mount: PierWebMount<PierWebSlotContexts[K]>,
  ): () => void;
  registerSidePaneTab(tab: PierSidePaneTabRegistration): () => void;
  openSidePaneTab(tabId: string): void;
  registerWorkspaceView(view: PierWorkspaceViewRegistration): () => void;
  openWorkspaceView(viewId: string): void;
  registerBubbleTransformer(fn: (text: string) => BubblePresentation): () => void;
  registerMentionRanker(
    fn: (context: {
      excludeSessionId?: string;
      pluginData?: Record<string, unknown>;
      isEn: boolean;
    }) => MentionRanks,
  ): () => void;
  registerSidebarPartitioner(
    fn: (
      sessions: readonly Session[],
      context?: { hasActiveFilter: boolean },
    ) => {
      hiddenSessionIds: Iterable<string>;
      attentionSessionIds?: Iterable<string>;
      searchLabels?: ReadonlyMap<string, string>;
      hasGroups?: boolean;
      suppressStandalone?: boolean;
    },
  ): () => void;
  registerSidebarSessionMenuProvider(
    fn: (
      session: Session,
      context: { isEn: boolean },
    ) => readonly SidebarSessionMenuItem[] | undefined,
  ): () => void;
}
