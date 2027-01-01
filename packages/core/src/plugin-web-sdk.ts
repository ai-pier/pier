import type {
  Agent,
  Approval,
  CapabilityOverviewResponse,
  ChannelOverviewResponse,
  Decision,
  Detail,
  DetailReadOptions,
  ExtensionSummaryResponse,
  HistoryPage,
  SessionHistoryRequest,
  LiveConversation,
  PermissionMode,
  PierEvent,
  PluginStateRecord,
  PluginStateWriteOptions,
  ProviderProfile,
  QuestionResponse,
  QuotaOverviewResponse,
  Receipt,
  ReplyImage,
  ReplyModels,
  ReplySettings,
  RuntimeSource,
  ScheduleOverviewResponse,
  SessionArtifact,
  SessionDailyActivityOptions,
  SessionDailyActivityResponse,
  SessionList,
  SessionMention,
  SessionPromptsResponse,
  SessionTopologyResponse,
  ToolBody,
  ToolBodyRef,
  TurnDelivery,
  UsageOverviewResponse,
} from './index.ts';

export interface PierWebSdkMarkSessionsReadOptions {
  /** Explicit ISO-8601 read watermark; the daemon stamps its own clock when omitted. */
  readAt?: string;
  signal?: AbortSignal;
}

export interface PierWebSdkMarkSessionsReadResult {
  /** Authoritative monotonic cursors for the requested sessions after the write. */
  cursors: Record<string, string>;
  /** Cursors that actually advanced on the server. */
  updated: Record<string, string>;
}

/**
 * Structural contract satisfied by `@ai-pier/sdk`'s `PierClient` so plugins can pass
 * `ctx.createSdkClient()` directly into `<PierSessionEmbed />`, HUD hooks, and HUD
 * components without type assertions or adapter glue.
 */
export interface PierWebSdkClient {
  readonly baseUrl: string;
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
  list(options?: { signal?: AbortSignal; includeHidden?: boolean }): Promise<SessionList>;
  read(id: string, options?: DetailReadOptions): Promise<Detail>;
  readHistory(id: string, options: SessionHistoryRequest): Promise<HistoryPage>;
  readPrompts?(id: string, options?: { signal?: AbortSignal }): Promise<SessionPromptsResponse>;
  readLive(id: string, options?: { signal?: AbortSignal }): Promise<LiveConversation>;
  readToolBody(id: string, ref: ToolBodyRef, options?: { signal?: AbortSignal }): Promise<ToolBody>;
  readArtifact?(
    sessionId: string,
    filePath: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionArtifact>;
  approvals(id: string, options?: { signal?: AbortSignal }): Promise<Approval[]>;
  decide(id: string, key: string, decision: Decision, requestId?: string): Promise<void>;
  answerQuestion(id: string, response: QuestionResponse, requestId: string): Promise<Receipt>;
  interrupt(
    id: string,
    turnId: string,
    requestId: string,
    options?: { signal?: AbortSignal },
  ): Promise<Receipt>;
  send(
    id: string,
    text: string,
    requestId?: string,
    options?: {
      images?: readonly ReplyImage[];
      mentions?: readonly SessionMention[];
      settings?: ReplySettings;
      delivery?: TurnDelivery;
      queueIfBusy?: boolean;
      sendNowIfBusy?: boolean;
    },
  ): Promise<Receipt>;
  replyModels(
    id: string,
    options?: { signal?: AbortSignal; refresh?: boolean },
  ): Promise<ReplyModels>;
  sessionPermissionModes(id: string, options?: { signal?: AbortSignal }): Promise<PermissionMode[]>;
  permissionModes(
    agent: Agent,
    options?: { signal?: AbortSignal; deviceId?: string },
  ): Promise<PermissionMode[]>;
  runtimes(options?: { signal?: AbortSignal; deviceId?: string }): Promise<RuntimeSource[]>;
  providers(options?: { signal?: AbortSignal }): Promise<ProviderProfile[]>;
  readQuotaOverview(options?: {
    deviceId?: string;
    signal?: AbortSignal;
  }): Promise<QuotaOverviewResponse>;
  readSessionReadCursors(options?: {
    sessionIds?: readonly string[];
    signal?: AbortSignal;
  }): Promise<Record<string, string>>;
  markSessionsRead(
    sessionIds: readonly string[],
    options?: PierWebSdkMarkSessionsReadOptions,
  ): Promise<PierWebSdkMarkSessionsReadResult>;
  readSessionTopology(options?: {
    sessionIds?: readonly string[];
    signal?: AbortSignal;
  }): Promise<SessionTopologyResponse>;
  readCapabilityOverview(options?: { signal?: AbortSignal }): Promise<CapabilityOverviewResponse>;
  readScheduleOverview(options?: { signal?: AbortSignal }): Promise<ScheduleOverviewResponse>;
  readChannelOverview(options?: { signal?: AbortSignal }): Promise<ChannelOverviewResponse>;
  readUsageOverview(options?: { signal?: AbortSignal }): Promise<UsageOverviewResponse>;
  readExtensionSummaries(options?: { signal?: AbortSignal }): Promise<ExtensionSummaryResponse>;
  readSessionDailyActivity(
    options?: SessionDailyActivityOptions,
  ): Promise<SessionDailyActivityResponse>;
  readPluginState<T extends Record<string, unknown> = Record<string, unknown>>(
    pluginId: string,
    options?: { signal?: AbortSignal },
  ): Promise<PluginStateRecord<T>>;
  writePluginState<T extends Record<string, unknown> = Record<string, unknown>>(
    pluginId: string,
    state: T,
    options?: PluginStateWriteOptions,
  ): Promise<PluginStateRecord<T>>;
  subscribe(
    onEvent: (event: PierEvent) => void,
    options?: {
      session?: string;
      after?: number;
      onError?: (message: string, closed: boolean, status?: number) => void;
      onReady?: (cursor: number, reset: boolean) => void;
      onCatalog?: (revision: number) => void;
      onPluginEvent?: (event: PierEvent) => void;
    },
  ): () => void;
  image(sessionId: string, key: string, options?: { signal?: AbortSignal }): Promise<Blob>;
  html(sessionId: string, key: string, options?: { signal?: AbortSignal }): Promise<string>;
}
