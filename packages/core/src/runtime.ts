import type {
  Agent,
  CreateMatterContext,
  Detail,
  PierEvent,
  PierMcpAccess,
  ProviderProbeResult,
  ProviderTranslator,
  ProviderWireApi,
  Receipt,
  ReplySettings,
  SessionList,
  SessionMcpProvider,
  SessionProviderResolver,
} from './index.ts';
import type { Binding } from './service.ts';

export const runtimeProtocolVersion = 1;
export const providerExtensionVersion = 1;
export const cliExtensionVersion = 1;
export const serverExtensionVersion = 1;

export interface RuntimeContext {
  env: Readonly<NodeJS.ProcessEnv>;
  options: Readonly<Record<string, unknown>>;
  sessionMcp(source: string): SessionMcpProvider;
  /** Optional host provider registry & per-session provider binding store (additive in v1). */
  providers?(source: string): SessionProviderResolver;
}

/** An explicitly installed local runtime module exports this contract as its default export. */
export interface RuntimeExtension {
  protocolVersion: typeof runtimeProtocolVersion;
  id: Agent;
  label: string;
  create(context: RuntimeContext): Omit<Binding, 'label'> | Promise<Omit<Binding, 'label'>>;
}

export interface ProviderExtensionContext {
  env: Readonly<NodeJS.ProcessEnv>;
  stateDir: string;
  options: Readonly<Record<string, unknown>>;
}

export interface ExtensionProviderDefinition {
  id: string;
  label: string;
  wireApi: ProviderWireApi;
  baseUrl: string;
  defaultModel?: string;
  /** Optional fallback model list when upstream does not expose /models. */
  models?: readonly string[];
  publicHeaders?: Readonly<Record<string, string>>;
  agents?: readonly Agent[];
  /** Optional launch-time dynamic credential / routing-header resolver (e.g. SSO, vault, env). */
  resolveCredentials?():
    | Promise<{ apiKey?: string; publicHeaders?: Readonly<Record<string, string>> } | undefined>
    | { apiKey?: string; publicHeaders?: Readonly<Record<string, string>> }
    | undefined;
  /** Optional custom upstream model catalog discovery (defaults to standard GET /models). */
  listModels?(options?: { refresh?: boolean }): Promise<readonly { id: string; name?: string }[]>;
  /** Optional custom connectivity/auth probe. */
  probe?(): Promise<ProviderProbeResult>;
}

export interface ProviderExtensionContribution {
  providers?: readonly ExtensionProviderDefinition[];
  translators?: readonly ProviderTranslator[];
  close?(): Promise<void> | void;
}

/** An explicitly installed gateway/provider extension module exports this contract as default. */
export interface ProviderExtension {
  protocolVersion: typeof providerExtensionVersion;
  id: string;
  label?: string;
  create(
    context: ProviderExtensionContext,
  ): ProviderExtensionContribution | Promise<ProviderExtensionContribution>;
}

/** Context passed to pluggable CLI extensions loaded from cli-extensions.json. */
export interface CliExtensionContext {
  /** Commander root Command instance where subcommands can be registered. */
  program: unknown;
  /** Opens an authenticated PierClient targeting the local daemon. */
  client(): unknown;
  /** Resolved local daemon configuration (port, state dir, baseUrl, project roots). */
  config: Readonly<{
    port: number;
    state: string;
    baseUrl: string;
    roots?: readonly string[];
  }>;
  /** Prints structured JSON to stdout for consistent CLI & agent consumption. */
  output(value: unknown): void;
  env: Readonly<NodeJS.ProcessEnv>;
  options: Readonly<Record<string, unknown>>;
}

/** An explicitly installed CLI extension module exports this contract as its default export. */
export interface CliExtension {
  protocolVersion: typeof cliExtensionVersion;
  id: string;
  description?: string;
  register(context: CliExtensionContext): void | Promise<void>;
}

/** Clean orthogonal hooks exposed by the Pier daemon to pluggable server extensions (matters, memory, orchestration). */
export interface PierServerExtensionHost {
  readonly stateDir: string;
  /** Mount extension HTTP routes inside the authenticated Pier /api scope. */
  registerRoutes(register: (api: unknown) => void): void;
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
      matterContext?: CreateMatterContext;
    }) => void | Promise<void>,
  ): () => void;
  /** Optional opt-in prompt transformer invoked ONLY when caller explicitly passes matterContext on session creation. */
  registerCreatePromptContributor(
    contributor: (input: {
      text: string;
      pierMcp?: PierMcpAccess;
      matterContext: CreateMatterContext;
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
    matterContext?: CreateMatterContext;
  }): Promise<Receipt>;
  log(
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ): void;
}

/** Pluggable daemon extension contract (e.g., recursive matters, pluggable memory stores, coordinator engines). */
export interface PierServerExtension {
  protocolVersion: typeof serverExtensionVersion;
  id: string;
  label?: string;
  register(host: PierServerExtensionHost): void | Promise<void>;
  close?(): void | Promise<void>;
}

export function runtimeStringOptions<K extends string>(
  options: RuntimeContext['options'],
  keys: readonly K[],
) {
  const allowed = new Set<string>(keys);
  for (const [key, value] of Object.entries(options)) {
    if (!allowed.has(key) || typeof value !== 'string' || !value.trim())
      throw new Error('Invalid runtime option: ' + key);
  }
  return options as Readonly<Partial<Record<K, string>>>;
}
