import type {
  Agent,
  Detail,
  PierEvent,
  RuntimeSource,
  Session,
  SessionArtifact,
  SessionTurnFailure,
} from './index.ts';
import type { PierWebSdkClient } from './plugin-web-sdk.ts';
import type { HostSessionMountHandle, HostSessionMountOptions } from './plugin-web-host-session.ts';
import type {
  PierCollaborationRecipeFooterContext,
  PierQuickConfigBannerContext,
  PierQuickConfigSectionRegistration,
} from './plugin-web-quick-config.ts';
export type * from './plugin-web-sdk.ts';
export type * from './plugin-web-host-session.ts';
export type * from './plugin-web-quick-config.ts';
export type { ScopedShareWorkbenchPresentation } from './scoped-share.ts';
export interface PierWebState {
  sessions: readonly Session[];
  selectedSessionId?: string;
  devices: readonly {
    id: string;
    name: string;
    online: boolean;
    maintenance?: import('./maintenance.ts').DeviceMaintenance;
  }[];
  catalogRevision?: number;
  /** Monotonic counter bumped on explicit user-triggered workspace refreshes. */
  manualRefreshEpoch?: number;
  /** Monotonic counter bumped whenever the user explicitly opens the new-session composer. */
  newSessionEpoch?: number;
  runtimes: readonly RuntimeSource[];
  dismissals?: Readonly<Record<string, string>>;
  /**
   * True while the browser is offline or the Hub/SSE link is down.
   * Optional for backward compatibility; plugins may use it to suppress
   * background refresh noise and show only actionable errors.
   */
  disconnected?: boolean;
  /** Authenticated principal role when known by the host ('admin' | 'user'). */
  principalRole?: 'admin' | 'user';
  /** Current workspace/Hub identifier when known by the host. */
  workspaceId?: string;
  /** Current workspace/Hub human-readable name when known by the host. */
  workspaceName?: string;
  /** True while the main session console view is actively displayed (false in fullscreen plugin views or mobile overlays). */
  consoleActive?: boolean;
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
  | 'pencil'
  | 'logout'
  | 'pin';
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
  emphasis?: 'default' | 'primary';
  disabled?: boolean;
  dividerBefore?: boolean;
  children?: readonly SidebarSessionMenuItem[];
  onSelect?(): void;
}
export interface PluginMessageExcerpt {
  sessionId: string;
  messageIds: readonly string[];
  role: 'user' | 'assistant';
  text: string;
  at?: string;
  isPartialSelection?: boolean;
}
export type MessageSelectionKind = 'single' | 'multi' | 'partial';
export interface MessageActionContext {
  session: Session;
  excerpts: readonly PluginMessageExcerpt[];
  selectionKind: MessageSelectionKind;
  isEn: boolean;
  close(): void;
}
export interface MessageActionItem {
  id: string;
  label: string;
  icon?: string;
  tone?: 'default' | 'primary' | 'danger';
  disabled?: boolean;
  title?: string;
  onSelect(): void | Promise<void>;
}
export type MessageActionProvider = (
  ctx: MessageActionContext,
) => readonly MessageActionItem[] | undefined;
export interface SessionGroupMemberBadgeContext {
  readonly groupId: string;
  readonly sessionId: string;
  readonly isActive: boolean;
  readonly isEn: boolean;
}
export interface SessionGroupMemberBadge {
  readonly label: string;
  readonly tone?: 'neutral' | 'active' | 'warning' | 'danger';
}
export type SessionGroupMemberBadgeProvider = (
  ctx: SessionGroupMemberBadgeContext,
) => SessionGroupMemberBadge | undefined;
export interface SessionGroupQuickAddContext {
  readonly groupId?: string;
  readonly sessionId: string;
  readonly isEn: boolean;
}
export interface SessionGroupQuickAddOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly agent: Agent;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly activate?: boolean;
}
export type SessionGroupQuickAddProvider = (
  ctx: SessionGroupQuickAddContext,
) => readonly SessionGroupQuickAddOption[] | undefined;
export interface SidebarSessionRowOptions {
  session: Session;
  selected?: boolean;
  pinnable?: boolean;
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
export interface PluginExecutionPickerValue {
  agent?: Agent;
  provider?: string;
  model?: string;
  effort?: string;
}
export interface PluginExecutionPickerOptions {
  value?: PluginExecutionPickerValue;
  placeholder?: string;
  clearLabel?: string;
  disabled?: boolean;
  testId?: string;
  onChange(next: PluginExecutionPickerValue | undefined): void;
}
export interface PluginExecutionPickerHandle {
  update(options: PluginExecutionPickerOptions): void;
  dispose(): void;
}
// Resolve the DOM constructor even when a bundled adapter inlines React's empty HTMLElement interface.
type PierWebContainer = InstanceType<typeof globalThis.HTMLElement>;

export interface PierSidePaneClient {
  request<T = unknown>(path: string, init?: RequestInit): Promise<T>;
  readArtifact?(
    sessionId: string,
    filePath: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionArtifact>;
}
export interface PierComposerContextImage {
  name: string;
  mimeType: string;
  dataUrl: string;
}
export interface PierComposerContextPayload {
  text?: string;
  markdown?: string;
  images?: readonly PierComposerContextImage[];
  focus?: boolean;
  sessionId?: string;
}
export type PierCoordinatorAssistTargetScope = 'hub-local' | 'any-online';
export type PierCoordinatorAssistCancelReason =
  | 'secret-blocked'
  | 'composer-has-unconfirmed-send'
  | 'catalog-loading'
  | 'unavailable'
  | 'restricted';
export interface PierCoordinatorAssistRequest {
  capability: string;
  pluginId?: string;
  title?: string;
  intent: string;
  stateSummary?: string;
  targetSessionId?: string;
  /**
   * Where the target coordinator must run:
   * - `'hub-local'`: Hub-local online sessions only (required for Hub-side config CLI commands).
   * - `'any-online'`: Any eligible online session across the workspace.
   */
  targetScope?: PierCoordinatorAssistTargetScope;
  skillHint?: string;
  /** 'draft' (default): 切换/定位主控并预填输入框+聚焦；'send-if-ready': 若目标主控空闲且可写且意图完整，支持用户明确提交后直接发送（否则安全退回预填草稿，绝不丢文案）。 */
  delivery?: 'draft' | 'send-if-ready';
}
export interface PierCoordinatorAssistResult {
  outcome: 'routed' | 'opened-new-session' | 'cancelled';
  delivery?: 'draft' | 'sent';
  reason?: PierCoordinatorAssistCancelReason;
  sessionId?: string;
  sessionTitle?: string;
}
export type PierCoordinatorResolverContext = Readonly<{
  capability?: string;
  pluginId?: string;
  targetScope?: PierCoordinatorAssistTargetScope;
}>;
export type PierCoordinatorResolver = (
  context: PierCoordinatorResolverContext,
) => string | undefined;
export type PierCoordinatorCandidateFilter = (session: Session) => boolean;
export interface PierWebCommand {
  id: string;
  title: string;
  subtitle?: string;
  shortcut?: string;
  group?: string;
  when?: () => boolean;
  run: () => void | Promise<void>;
}
export interface PierRegisteredCommand extends PierWebCommand {
  key: string;
  pluginId: string;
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
  /** Safely append draft text/markdown or draft image attachments to the session composer and focus it. Never auto-sends. */
  appendComposerContext(payload: PierComposerContextPayload): Promise<void>;
  /** Register a global workspace command (automatically disposed when this pane unmounts). */
  registerCommand(command: PierWebCommand): () => void;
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
  /**
   * Optional reactive visibility watcher invoked when the active visibility context changes.
   * Call `notify()` when asynchronous capability probes resolve so the host re-evaluates `isVisible(ctx)`.
   */
  watchVisibility?(ctx: PierSidePaneVisibilityContext, notify: () => void): (() => void) | void;
  mount(container: PierWebContainer, ctx: PierSidePaneContext): PierSidePaneCleanup;
}
export interface PierWorkspaceViewSelectSessionOptions {
  /** When true, navigating back from the selected session returns to the originating workspace view. */
  returnToCurrentView?: boolean;
}

export type PierHostViewTarget = 'sessions' | 'quick-config' | 'plugins' | 'settings';

/** Optional host editor. The embedding view owns its draft, attachments and delivery. */
export interface PierComposerEditor {
  readonly markdown: boolean;
  mount(container: PierWebContainer): {
    update(options: {
      value: string;
      ariaLabel: string;
      testId: string;
      placeholder: string;
      disabled: boolean;
      acceptsImages: boolean;
      onChange(value: string, caret: number): void;
      onSelectionChange?(value: string, caret: number): void;
      onMentionKeyDown?(event: KeyboardEvent): boolean;
      onSubmit(): void;
    }): void;
    getCaret(): number | undefined;
    focusAt(caret: number): void;
    dispose(): void;
  };
}

export interface PierWorkspaceViewContext {
  composerEditor?: PierComposerEditor;
  client: PierSidePaneClient;
  locale: 'zh' | 'en';
  isEn: boolean;
  theme: 'light' | 'dark';
  isActive: boolean;
  selectSession(id: string, options?: PierWorkspaceViewSelectSessionOptions): void;
  /** Open an existing session in the unified side-pane preview drawer without switching the main workspace view. */
  previewSession?(sessionId: string): void;
  openSidePaneTab(tabId: string): void;
  navigateView(viewId: string): void;
  /** Open the host extension management view without hardcoding a URL. */
  openPlugins?: () => void;
  /** Navigate to a built-in host view (`sessions`, `quick-config`, `plugins`, or `settings`) without hardcoding a URL. */
  openView?: (view: PierHostViewTarget) => void;
  /** Open the host plugin manager focused on a specific plugin's `settings.plugin` panel without hardcoding a URL. */
  openPluginSettings?(pluginId: string): void;
  /** Create an authenticated SDK client backed by the host's active session transport. */
  createSdkClient?(): PierWebSdkClient;
  /**
   * Register an overlay/drawer/modal on the host's mobile back stack and desktop Escape stack.
   * Returns a cleanup function that pops the layer if dismissed programmatically.
   */
  pushOverlayLayer?(onDismiss: () => void): () => void;
  /** Subscribe to incremental workspace SSE events (reuses the host's main SSE stream). */
  onEvent?(listener: (event: PierEvent) => void): () => void;
  /** Subscribe to plugin-emitted SSE events filtered by plugin ID or event type. */
  onPluginEvent?(pluginIdOrType: string, listener: (event: PierEvent) => void): () => void;
}
export type WebPluginMountContext = PierWorkspaceViewContext;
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
  /**
   * Optional placement hint in the primary navigation rail.
   * `'primary'` (default) shows directly in the top primary view strip;
   * `'secondary'` groups lower-frequency views into the rail's overflow "More" menu and command palette.
   */
  placement?: 'primary' | 'secondary';
  keepMounted?: boolean;
  /** Optional dynamic visibility predicate evaluated on render (re-read on host.invalidate()). Defaults to visible. */
  isVisible?(): boolean;
  /** Optional dynamic badge count rendered on desktop rail / mobile tab bar (re-read on host.invalidate()). */
  getBadgeCount?(): number | undefined;
  mount(container: PierWebContainer, ctx: PierWorkspaceViewContext): PierWorkspaceViewCleanup;
}
export interface PierWebSlotContexts {
  'home.attention': { isEn: boolean; locale: 'zh' | 'en' };
  'home.context-pills': {
    supportsPierMcp?: boolean;
    pluginData: Record<string, unknown>;
    setPluginData(value: unknown): void;
    busy: boolean;
    enableMcp(): void;
    disableMcp?(): void;
    isEn: boolean;
    locale: 'zh' | 'en';
    cwd?: string;
    agent?: Agent;
    deviceId?: string;
    text?: string;
    /** When true, the caller explicitly requested a standalone session detached from automatic grouping/binding. */
    standalone?: boolean;
    /** Clear a caller-requested standalone flag when the user explicitly selects a non-standalone scope. */
    onClearStandalone?(): void;
  };
  'settings.plugin': {
    isEn: boolean;
    mountExecutionPicker?(
      container: PierWebContainer,
      options: PluginExecutionPickerOptions,
    ): PluginExecutionPickerHandle;
  };
  'sidebar.banner': { isEn: boolean; locale: 'zh' | 'en'; hasActiveFilter: boolean };
  'sidebar.top': {
    sessions: readonly Session[];
    /** Sessions passing non-triage host filters (device, runtime/agent, search) prior to triage narrowing. */
    scopedSessions?: readonly Session[];
    selectedSessionId?: string;
    search: string;
    triage: string;
    hasActiveFilter: boolean;
    /** True while the host session catalog is still performing its initial load. */
    loading?: boolean;
    clearFilters?(): void;
    isEn: boolean;
    grouped: boolean;
    dismissals?: Readonly<Record<string, string>>;
    dismissible: ReadonlySet<string>;
    dismiss(session: Session): void;
    pinnedSessionIds?: readonly string[];
    mountSessionRow(
      container: PierWebContainer,
      options: SidebarSessionRowOptions,
    ): SidebarSessionRowHandle;
  };
  /** Read-only identity badges while header actions are in the overflow menu. */
  'session.header.compact': { session: Session; isEn: boolean };
  'session.header.actions': { session: Session; isEn: boolean };
  'thread.top': {
    session: Session;
    locale: 'zh' | 'en';
    isEn: boolean;
    theme: 'light' | 'dark';
    canReply: boolean;
    isActive: boolean;
    sendMessage(text: string): Promise<void>;
  };
  'composer.top': {
    session: Session;
    locale: 'zh' | 'en';
    isEn: boolean;
    canReply: boolean;
    isActive: boolean;
  };
  'new-session.fields': {
    pluginData: Record<string, unknown>;
    setPluginData(value: unknown): void;
    busy: boolean;
    enableMcp(): void;
    /** When true, the caller explicitly requested a standalone session detached from automatic grouping/binding. */
    standalone?: boolean;
    /** Clear a caller-requested standalone flag when the user explicitly selects a non-standalone scope. */
    onClearStandalone?(): void;
  };
  'quick-config.banner': PierQuickConfigBannerContext;
  'collaboration-recipe.footer': PierCollaborationRecipeFooterContext;
  'session-escape-actions': SessionEscapeActionsContext;
  'scoped-share.manage': ScopedShareManagementContext;
  'workbench.sidePane': PierSidePaneContext;
  overlay: Record<string, never>;
}

/** Generic owner-side context passed when mounting a scoped-share management UI extension. */
export interface ScopedShareManagementContext {
  readonly provider: string;
  readonly scopeId: string;
  readonly locale: 'zh' | 'en';
  readonly isEn: boolean;
  readonly theme: 'light' | 'dark';
  readonly close: () => void;
}

/** Generic read-only context for session continuation / escape action plugins. */
export interface SessionEscapeActionsContext {
  sessionId: string;
  detail: Detail;
  lastFailure?: SessionTurnFailure;
  lastFailedUserText?: string;
  canFork: boolean;
  disabled: boolean;
  locale: 'zh' | 'en';
  isEn: boolean;
  openDefaultContinueModal(): void;
  openDefaultForkDialog?(providerId?: string): void;
  /**
   * Invoke with `true` when a plugin renders a replacement continuation action
   * for the active session and wants to suppress duplicate default buttons.
   */
  setSuppressDefaultContinuation?(suppress: boolean): void;
}
export type PierWebSlot = keyof PierWebSlotContexts;
export type PierWebMount<C> = (
  container: PierWebContainer,
  context: C,
) => void | { update?(context: C): void; dispose?(): void };
export interface BubblePresentation {
  text: string;
  pills?: Array<{ label: string; title?: string; tone?: string; sessionId?: string }>;
}
export interface MentionGroup {
  /** Stable across searches and locale changes. Use the same metadata for every member. */
  id: string;
  /** Displayed once per group and matched by the picker. */
  label: string;
  /** Lower comes first. Ties use the most recently updated matching session. */
  order?: number;
  badge?: string;
}
export interface MentionRank {
  group?: MentionGroup;
  /** Inside a group, higher scores come first, then most recently updated. */
  score: number;
  label?: string;
  search?: string;
  highlight?: boolean;
}
export type MentionRanks = ReadonlyMap<string, MentionRank>;
export interface PierWebPluginHost {
  /** Whether a workspace view owned by this plugin is currently visible in the host. */
  readonly viewVisible?: boolean;
  /** Subscribe to visibility transitions of this plugin's workspace view (`true` when active, `false` when hidden in LRU). */
  onViewVisibilityChange?(listener: (visible: boolean) => void): () => void;
  /** Mount the host's native session thread and composer into a plugin-owned container via portal. */
  mountHostSession?(options: HostSessionMountOptions): HostSessionMountHandle;
  request<T>(path: string, init?: RequestInit): Promise<T>;
  getState(): PierWebState;
  subscribe(fn: () => void): () => void;
  /** Subscribe to incremental workspace SSE events (reuses the host's main SSE stream). */
  onEvent?(listener: (event: PierEvent) => void): () => void;
  /** Subscribe to plugin-emitted SSE events filtered by plugin ID or event type. */
  onPluginEvent?(pluginIdOrType: string, listener: (event: PierEvent) => void): () => void;
  selectSession(id: string, options?: PierWorkspaceViewSelectSessionOptions): void;
  /** Open an existing session in the unified side-pane preview drawer without switching the main workspace session. */
  previewSession?(sessionId: string): void;
  openNewSession(opts?: {
    pluginData?: Record<string, unknown>;
    titleHint?: string;
    initialText?: string;
    enableMcp?: boolean;
    sourceSessionId?: string;
    deviceId?: string;
    /** When true, requests a standalone session detached from automatic plugin grouping/binding. */
    standalone?: boolean;
  }): void;
  refreshCatalog(): void;
  invalidate(): void;
  /** Re-evaluate registered side-pane tab visibility and metadata (e.g. after async context probes settle). */
  invalidateSidePaneTabs(): void;
  registerSlot<K extends PierWebSlot>(
    name: K,
    mount: PierWebMount<PierWebSlotContexts[K]>,
  ): () => void;
  registerSidePaneTab(tab: PierSidePaneTabRegistration): () => void;
  openSidePaneTab(tabId: string): void;
  registerWorkspaceView(view: PierWorkspaceViewRegistration): () => void;
  openWorkspaceView(viewId: string): void;
  /** Register a high-frequency section card rendered inside the native Quick Config view. */
  registerQuickConfigSection?(section: PierQuickConfigSectionRegistration): () => void;
  /** Open the host extension management view without hardcoding a URL. */
  openPlugins?: () => void;
  /** Navigate to a built-in host view (`sessions`, `quick-config`, `plugins`, or `settings`) without hardcoding a URL. */
  openView?: (view: PierHostViewTarget) => void;
  /** Open the host plugin manager focused on a specific plugin's `settings.plugin` panel without hardcoding a URL. */
  openPluginSettings?(pluginId: string): void;
  /** Safely append draft text/markdown or draft image attachments to the session composer and focus it. Never auto-sends. */
  appendComposerContext(payload: PierComposerContextPayload): Promise<void>;
  /**
   * Launch a setup/assist flow with an Agent. By default (when `targetSessionId` is omitted),
   * opens a standalone new MCP-enabled session prefilled with the request instead of routing into
   * an existing coordinator. Only when `targetSessionId` is explicitly supplied does it target
   * that specific session (falling back to a standalone new session if unavailable). Optional for
   * backward compatibility with older Web hosts.
   */
  configureWithCoordinator?(
    request: PierCoordinatorAssistRequest,
  ): Promise<PierCoordinatorAssistResult>;
  /** Register a priority coordinator session resolver (kept for backward compatibility and explicit helpers). Returns a disposer. Optional for backward compatibility with older Web hosts. */
  registerCoordinatorResolver?(resolver: PierCoordinatorResolver): () => void;
  /** Register a candidate eligibility filter applied when validating an explicitly targeted session (e.g. excluding archived bindings or managed child sessions). Optional for backward compatibility with older Web hosts. */
  registerCoordinatorCandidateFilter?(filter: PierCoordinatorCandidateFilter): () => void;
  /** Register a global workspace command available to the CommandBar palette and shortcut dispatcher. */
  registerCommand(command: PierWebCommand): () => void;
  /** Return currently registered global workspace commands (filtered by `when()` unless `includeUnavailable` is true). */
  getRegisteredCommands(options?: {
    includeUnavailable?: boolean;
  }): readonly PierRegisteredCommand[];
  registerBubbleTransformer(fn: (text: string) => BubblePresentation): () => void;
  /** Run all registered bubble transformers on raw user message text. Optional for backward compatibility with older Web hosts. */
  transformBubble?(text: string): BubblePresentation;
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
      context?: { hasActiveFilter: boolean; isEn?: boolean },
    ) => {
      hiddenSessionIds: Iterable<string>;
      attentionSessionIds?: Iterable<string>;
      suppressedFailureAttentionIds?: Iterable<string>;
      searchLabels?: ReadonlyMap<string, string>;
      sessionPills?: ReadonlyMap<string, readonly SidebarSessionPill[]>;
      hasGroups?: boolean;
      suppressStandalone?: boolean;
      standaloneFocused?: boolean;
      suppressEmptyState?: boolean;
    },
  ): () => void;
  registerSidebarSessionMenuProvider(
    fn: (
      session: Session,
      context: { isEn: boolean },
    ) => readonly SidebarSessionMenuItem[] | undefined,
  ): () => void;
  registerMessageActionProvider(provider: MessageActionProvider): () => void;
  /** Register an optional read-only status badge provider for members inside a logical session group selector. */
  registerSessionGroupMemberBadgeProvider?(provider: SessionGroupMemberBadgeProvider): () => void;
  /** Register optional quick-add runtime/model presets shown in the session group add-member dialog. */
  registerSessionGroupQuickAddProvider?(provider: SessionGroupQuickAddProvider): () => void;
}
