import { randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyRequest } from 'fastify';
import fastifySSE from '@fastify/sse';
import { z } from 'zod';
import { EventStore } from './event-store.ts';
import { SessionDirectory } from './session-directory.ts';
import { NativeObserver } from './observer.ts';
import { pluginManagementRoutes } from './plugin-management-routes.ts';
import { sessionImageRoutes } from './session-images.ts';
import { eventRoutes } from './event-stream.ts';
import { agentReadRoutes, writeDiscovery } from './agent-routes.ts';
import { agentToolInputs, createAgentToolExecutor, parseAgentToolCall } from './agent-tools.ts';
import { createNativeSession } from './create-session.ts';
import { answerNativeQuestion, parseQuestionSubmission } from './questions.ts';
import { listLocalDirectories } from './directories.ts';
import serveStatic from '@fastify/static';
import { replyImageSchema, validateReplyImages } from './reply-images.ts';
import {
  PierError,
  canArchiveSession,
  computeSessionAttention,
  historyLimits,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  replyImageLimits,
  resolvePermissionModeForCeiling,
  agentIdPattern,
  pierMcpAccessModes,
  nativeProviderId,
  providerIdPattern,
  providerWireApis,
  sessionMentionLimits,
  sessionMentionModes,
  sessionVisibilities,
  sessionWaitTargets,
  shareIdPattern,
  shareModes,
  sortAttentionItems,
  type Activity,
  type Agent,
  type AttentionItem,
  type AttentionSnapshot,
  type Detail,
  type DeviceEnrollInput,
  type DevicePairCodeResult,
  type DevicePairRedeemInput,
  type PierEvent,
  type PierMcpAccess,
  type ProbeProviderDraftInput,
  type ProviderWireApi,
  type Receipt,
  type ReplyImage,
  type ReplySettings,
  type TurnDelivery,
  type Session,
  type SessionArchiveResult,
  type SessionList,
  type SessionMention,
  type SessionRenameResult,
  type SessionStatusSummary,
  type SessionVisibility,
  type SessionWaitResult,
  type SessionWaitUntil,
  type ShareMode,
  type ToolBodyRef,
  type TranscriptReadOptions,
  type UpsertProviderInput,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type {
  ConsumedPluginStreamTicket,
  HumanSendLifecycleEvent,
  IssuedPluginStreamTicket,
  PierPlugin,
  PierPluginDeviceInfo,
  PierPluginWebSocketConnection,
  PierPluginWebSocketHandler,
  PluginAttentionProvider,
  PluginPrincipal,
  PluginResourceAction,
  PluginRouteOptions,
  PluginStreamTicketOptions,
  PluginSubject,
  PluginWebSocketHandle,
  PluginWebSocketOptions,
  PluginWorkspaceInfo,
  PluginWorkspaceRole,
  SessionCreationHook,
  TrustedCallerSession,
} from '@ai-pier/core/plugin';
import { normalizePublicBasePath } from './config.ts';
import {
  pluginServer,
  authorizedAsset,
  type PluginHostBindings,
  type PluginServerHost,
} from './plugin-server.ts';
import {
  formatPluginRemediationHint,
  type PluginLoadFailure,
  type PluginManagement,
} from './plugins.ts';
import {
  accessLinkPattern,
  type SessionIsolationMetadata,
  type SessionPermissionLock,
  type ShareGrant,
} from './journal.ts';
import { createMemoryHubEventBus, type HubEventBus } from './storage/event-bus.ts';
import type { EventStoreInput } from './storage/event-types.ts';
import { asEventStorage, asJournalStorage } from './storage/sqlite.ts';
import type { JournalStoreInput, PierHubStorage } from './storage/types.ts';
import { ProviderStore } from './provider-store.ts';
import { assertMentionsAllowed, resolveAndFormatMentions } from './mentions.ts';
import websocket from '@fastify/websocket';
import { DeviceHub, parseRemote, type PendingDeviceStream } from './device-hub.ts';
import { FederatedService } from './federated-service.ts';
import { hubOrigin, maxDeviceFrame } from './device-wire.ts';
import type { DeviceNode } from './device-node.ts';
import { NodePluginRuntime } from './node-plugin-runtime.ts';
import { enrollWithHub, invitationLink, joinHub, pairWithCode } from './device-pairing.ts';
import { channel } from 'node:diagnostics_channel';
import {
  isLocalBrowser,
  localBrowserApprovalRoutes,
  type LocalBrowserApproval,
} from './local-browser-approval.ts';
import {
  checkRequestOrigin,
  matchesServiceToken,
  normalizeAllowedOrigins,
  prepareServiceTokens,
  resolveSessionOwner,
  type HubAuthPolicy,
  type HubEventListener,
  type HubPrincipal,
  type HubSessionAction,
} from './hub-policy.ts';

export interface ServerDependencies {
  service: PierService;
  journal: JournalStoreInput;
  /** Optional Hub storage container owned by this server (checked by `/readyz` and closed on shutdown). */
  storage?: PierHubStorage;
  /** Optional explicit EventStore / EventStorage override (defaults to `storage.events` or local SQLite). */
  events?: EventStoreInput;
  /** Optional explicit HubEventBus override (defaults to `storage.eventBus` or in-memory bus). */
  eventBus?: HubEventBus;
  providers?: ProviderStore;
  webRoot?: string;
  logLevel?: string;
  hub?: DeviceHub;
  node?: DeviceNode;
  tls?: { key: Buffer; cert: Buffer };
  localBrowserApproval?: LocalBrowserApproval;
  policy?: HubAuthPolicy;
  onEvent?: HubEventListener;
  /** Optional provider returning an auto-detected remote HTTPS origin (e.g. Tailscale Serve) for hub pairing UI. */
  suggestOrigin?: () => Promise<string | undefined>;
  plugins?: readonly PierPlugin[];
  /** Non-fatal plugin load failures captured before server startup (exposed for structured logs & diagnostics). */
  pluginFailures?: readonly PluginLoadFailure[];
  /** Only a standalone CLI host owns the persistent plugin configuration. */
  pluginManagement?: PluginManagement;
  /** Optional version reported by `GET /healthz` (falls back to package.json). */
  version?: string;
  /** Optional predicate returning true while the host process is draining for graceful shutdown. */
  isShuttingDown?: () => boolean;
  /** Optional public base path prefix when deployed behind a subpath reverse proxy (e.g. `'/pier-hub'`). */
  publicBasePath?: string;
  /** Whether to trust `X-Forwarded-Prefix` and `X-Forwarded-Proto` from a reverse proxy (default `false`). */
  trustForwardedPrefix?: boolean;
}
const params = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', maxLength: 200 } },
};
const historyTurnCounts = {
  enum: Array.from({ length: historyLimits.maxTurns }, (_, i) => String(i + 1)),
};
const toolBodyMode = { enum: ['on-demand'] };
const replySettingsSchema = {
  type: 'object',
  anyOf: [
    { required: ['model'] },
    { required: ['effort'] },
    { required: ['permissionMode'] },
    { required: ['provider'] },
  ],
  additionalProperties: false,
  properties: {
    model: { type: 'string', maxLength: 128, pattern: '\\S' },
    effort: { type: 'string', maxLength: 32, pattern: '\\S' },
    permissionMode: { type: 'string', maxLength: 64, pattern: '\\S' },
    provider: { type: 'string', pattern: providerIdPattern.source },
  },
};
const sessionMentionsSchema = {
  type: 'array',
  maxItems: sessionMentionLimits.count,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['sessionId'],
    properties: {
      sessionId: { type: 'string', minLength: 1, maxLength: 200 },
      title: { type: 'string', maxLength: sessionMentionLimits.titleChars },
      agent: { type: 'string', pattern: agentIdPattern.source },
      deviceName: { type: 'string', maxLength: 128 },
      cwd: { type: 'string', maxLength: 1024 },
      mode: { enum: [...sessionMentionModes] },
    },
  },
};
const providerIdParams = {
  type: 'object',
  required: ['providerId'],
  properties: { providerId: { type: 'string', pattern: providerIdPattern.source } },
};
const providerWireApiParams = {
  type: 'object',
  required: ['wireApi'],
  properties: { wireApi: { enum: [...providerWireApis] } },
};
const setProviderDefaultSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['providerId'],
  properties: {
    providerId: {
      anyOf: [{ type: 'null' }, { type: 'string', pattern: providerIdPattern.source }],
    },
  },
};
const upsertProviderSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['label', 'wireApi', 'baseUrl'],
  properties: {
    label: { type: 'string', minLength: 1, maxLength: 80 },
    wireApi: { enum: [...providerWireApis] },
    baseUrl: { type: 'string', minLength: 1, maxLength: 2048 },
    defaultModel: { type: 'string', maxLength: 128 },
    models: {
      type: 'array',
      maxItems: 100,
      items: { type: 'string', maxLength: 128 },
    },
    publicHeaders: {
      type: 'object',
      maxProperties: 24,
      additionalProperties: { type: 'string', maxLength: 1024 },
    },
    apiKeyEnv: { type: 'string', maxLength: 128 },
    apiKey: { type: 'string', maxLength: 4096 },
    agents: {
      type: 'array',
      maxItems: 32,
      items: { type: 'string', pattern: agentIdPattern.source },
    },
  },
};
const probeProviderDraftSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['wireApi', 'baseUrl'],
  properties: {
    wireApi: { enum: [...providerWireApis] },
    baseUrl: { type: 'string', minLength: 1, maxLength: 2048 },
    publicHeaders: {
      type: 'object',
      maxProperties: 24,
      additionalProperties: { type: 'string', maxLength: 1024 },
    },
    apiKeyEnv: { type: 'string', maxLength: 128 },
    apiKey: { type: 'string', maxLength: 4096 },
    existingId: { type: 'string', pattern: providerIdPattern.source },
  },
};
const forkBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId'],
  properties: {
    text: { type: 'string', maxLength: 64000 },
    images: replyImageSchema,
    settings: replySettingsSchema,
    mentions: sessionMentionsSchema,
    pierMcp: { type: 'string', enum: [...pierMcpAccessModes] },
    maxPermissionMode: {
      anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 64, pattern: '\\S' }],
    },
    visibility: { type: 'string', enum: [...sessionVisibilities] },
    ephemeral: { type: 'boolean' },
    delegatedOwnerId: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
    requestId: { type: 'string', format: 'uuid' },
  },
};
const passwordSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['password'],
  properties: { password: { type: 'string', minLength: 12, maxLength: 1024 } },
};
const shareIdParams = {
  type: 'object',
  required: ['shareId'],
  properties: { shareId: { type: 'string', pattern: shareIdPattern.source } },
};
const sessionShareParams = {
  type: 'object',
  required: ['id', 'shareId'],
  properties: {
    id: { type: 'string', maxLength: 200 },
    shareId: { type: 'string', pattern: shareIdPattern.source },
  },
};
const sharePasswordSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['password'],
  properties: { password: { type: 'string', minLength: 6, maxLength: 1024 } },
};
const createShareSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['password'],
  properties: {
    password: { type: 'string', minLength: 6, maxLength: 1024 },
    mode: { enum: [...shareModes] },
    ttlHours: {
      anyOf: [{ type: 'null' }, { type: 'number', minimum: 1, maximum: 8760 }],
    },
  },
};
const sessionGrantParams = {
  type: 'object',
  required: ['id', 'grantId'],
  properties: {
    id: { type: 'string', maxLength: 200 },
    grantId: { type: 'string', format: 'uuid' },
  },
};
const createGrantSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: { enum: [...shareModes] },
    ttlSeconds: { type: 'integer', minimum: 60, maximum: 2_592_000 },
    subject: { type: 'string', minLength: 1, maxLength: 256 },
  },
};
const sessionWaitSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    until: { enum: [...sessionWaitTargets] },
    afterCursor: { type: 'integer', minimum: 0 },
    timeoutSeconds: { type: 'integer', minimum: 1, maximum: 300 },
  },
};
const deviceEnrollBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['deviceId', 'name', 'token'],
  properties: {
    deviceId: { type: 'string', format: 'uuid' },
    name: { type: 'string', minLength: 1, maxLength: 128 },
    token: { type: 'string', pattern: accessLinkPattern },
    ownerId: { type: 'string', minLength: 1, maxLength: 256 },
  },
};
const nodeEnrollBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['origin', 'authToken'],
  properties: {
    origin: { type: 'string', minLength: 1, maxLength: 2048 },
    authToken: { type: 'string', minLength: 1, maxLength: 4096 },
    pin: { type: 'string', pattern: accessLinkPattern },
    name: { type: 'string', minLength: 1, maxLength: 128 },
  },
};
const nodePairCodeRedeemSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['origin', 'code'],
  properties: {
    origin: { type: 'string', minLength: 1, maxLength: 2048 },
    code: { type: 'string', pattern: accessLinkPattern },
    pin: { type: 'string', pattern: accessLinkPattern },
    name: { type: 'string', minLength: 1, maxLength: 128 },
  },
};
const batchSessionStatusSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sessionIds'],
  properties: {
    sessionIds: {
      type: 'array',
      minItems: 0,
      maxItems: 100,
      items: { type: 'string', minLength: 1, maxLength: 200 },
    },
  },
};
const patchSessionSchema = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['title'],
      properties: {
        title: { anyOf: [{ type: 'null' }, { type: 'string', maxLength: 2000 }] },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['archived'],
      properties: { archived: { type: 'boolean' } },
    },
  ],
};
async function passwordHash(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scryptCallback(
      password,
      salt,
      32,
      { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}
async function hashNewPassword(password: string) {
  const salt = randomBytes(16).toString('base64url');
  const derived = await passwordHash(password, salt);
  return salt + ':' + derived.toString('base64url');
}
async function verifyPasswordHash(password: string, verifier: string) {
  const [salt, encoded] = verifier.split(':');
  if (!salt || !encoded) return false;
  const actual = await passwordHash(password, salt);
  const expectedHash = Buffer.from(encoded, 'base64url');
  return actual.length === expectedHash.length && timingSafeEqual(actual, expectedHash);
}
const readOnlyShareRoutes = new Set([
  '/api/sessions/:id',
  '/api/sessions/:id/conversation',
  '/api/sessions/:id/history',
  '/api/sessions/:id/tool-body',
  '/api/sessions/:id/live',
  '/api/sessions/:id/images/:key',
  '/api/sessions/:id/visualizations/:key',
]);
const readOnlySharePostRoutes = new Set(['/api/sessions/:id/wait']);
const replyShareGetRoutes = new Set([
  '/api/sessions/:id/models',
  '/api/sessions/:id/permission-modes',
]);
const replySharePostRoutes = new Set(['/api/sessions/:id/messages', '/api/sessions/:id/interrupt']);

function assertShareScope(
  grant: ShareGrant,
  method: string,
  route: string | undefined,
  paramsObj: Record<string, unknown> | undefined,
  queryObj: Record<string, unknown> | undefined,
) {
  const targetId = typeof paramsObj?.id === 'string' ? paramsObj.id : undefined;
  if (method === 'GET' && route === '/api/events') {
    if (queryObj?.session === grant.sessionId) return;
  } else if (method === 'GET' && route && readOnlyShareRoutes.has(route)) {
    if (targetId === grant.sessionId) return;
  } else if (method === 'POST' && route && readOnlySharePostRoutes.has(route)) {
    if (targetId === grant.sessionId) return;
  } else if (grant.mode === 'reply') {
    if (method === 'GET' && route === '/api/operations/:requestId') return;
    if (method === 'GET' && route && replyShareGetRoutes.has(route) && targetId === grant.sessionId)
      return;
    if (
      method === 'POST' &&
      route &&
      replySharePostRoutes.has(route) &&
      targetId === grant.sessionId
    )
      return;
  }
  throw new PierError('share_scope_denied', '当前分享权限仅限访问指定的单个会话。', 403);
}

const sessionReadRoutes = new Set([
  '/api/sessions/:id',
  '/api/sessions/:id/conversation',
  '/api/sessions/:id/history',
  '/api/sessions/:id/tool-body',
  '/api/sessions/:id/live',
  '/api/sessions/:id/images/:key',
  '/api/sessions/:id/visualizations/:key',
  '/api/sessions/:id/artifact',
  '/api/sessions/:id/models',
  '/api/sessions/:id/permission-modes',
  '/api/sessions/:id/wait',
]);
const sessionReplyRoutes = new Set([
  '/api/sessions/:id/messages',
  '/api/sessions/:id/interrupt',
  '/api/sessions/:id/approvals/inspect',
  '/api/sessions/:id/approvals/decision',
  '/api/sessions/:id/questions/answer',
]);
const sessionManageRoutes = new Set([
  '/api/sessions/:id/shares',
  '/api/sessions/:id/shares/:shareId',
  '/api/sessions/:id/grants',
  '/api/sessions/:id/grants/:grantId',
]);

function sessionActionForRoute(
  method: string,
  route: string | undefined,
  paramsObj: Record<string, unknown> | undefined,
  queryObj: Record<string, unknown> | undefined,
): { action: HubSessionAction; sessionId: string } | undefined {
  if (!route) return undefined;
  if (method === 'GET' && route === '/api/events' && typeof queryObj?.session === 'string') {
    return { action: 'read', sessionId: queryObj.session };
  }
  const sessionId = typeof paramsObj?.id === 'string' ? paramsObj.id : undefined;
  if (!sessionId) return undefined;
  if (method === 'PATCH' && route === '/api/sessions/:id') return { action: 'manage', sessionId };
  if (sessionReadRoutes.has(route)) return { action: 'read', sessionId };
  if (sessionReplyRoutes.has(route)) return { action: 'reply', sessionId };
  if (sessionManageRoutes.has(route)) return { action: 'manage', sessionId };
  return undefined;
}

function matchesWaitEvent(until: SessionWaitUntil, event: PierEvent): string | undefined {
  if (until === 'any_change') return event.type;
  if (until === 'approval') {
    if (event.type === 'session.activity' && event.activity?.state === 'waiting-approval') {
      return 'activity:waiting-approval';
    }
    return undefined;
  }
  if (
    event.type === 'turn.completed' ||
    event.type === 'turn.failed' ||
    event.type === 'turn.interrupted'
  ) {
    return event.type;
  }
  if (event.type === 'session.activity' && event.activity) {
    if (until === 'idle' && event.activity.state === 'idle') return 'activity:idle';
    if (
      until === 'turn_end' &&
      (event.activity.state === 'idle' ||
        event.activity.state === 'waiting-approval' ||
        event.activity.state === 'waiting-input')
    ) {
      return 'activity:' + event.activity.state;
    }
  }
  return undefined;
}

function activityAfterEvent(event: PierEvent, fallback: Activity): Activity {
  if (event.activity) return event.activity;
  if (
    event.type === 'turn.completed' ||
    event.type === 'turn.failed' ||
    event.type === 'turn.interrupted'
  ) {
    return { state: 'idle' };
  }
  return fallback;
}

function sanitizeSharedDetail(detail: Detail, grant: ShareGrant): Detail {
  const projectName = detail.session.cwd.split(/[\\/]/).filter(Boolean).pop() ?? detail.session.cwd;
  const {
    customTitle: _omitCustomTitle,
    archived: _omitArchived,
    pierMcp: _omitMcp,
    device: _omitDevice,
    provider: _omitSessionProvider,
    ...session
  } = detail.session;
  const {
    provider: _omitProvider,
    pendingQuestions: _omitQuestions,
    steerableTurnId: _omitSteer,
    queueableTurnId: _omitQueue,
    queuedMessages: _omitQueued,
    ...restDetail
  } = detail;
  const baseDetail: Detail = {
    ...restDetail,
    session: { ...session, cwd: projectName },
    canReview: false,
    canFork: false,
    forkRequiresPrompt: false,
  };
  if (grant.mode === 'read-only') {
    return {
      ...baseDetail,
      access: { mode: 'read-only', reason: '当前为只读分享会话，仅可查看内容。' },
      canConfigureReply: false,
      acceptsImages: false,
      interruptibleTurnId: undefined,
    };
  }
  return baseDetail;
}
const body = {
  type: 'object',
  required: ['text', 'requestId'],
  additionalProperties: false,
  properties: {
    actor: { type: 'string', enum: ['agent'] },
    text: { type: 'string', maxLength: 64000 },
    images: replyImageSchema,
    settings: replySettingsSchema,
    delivery: {
      type: 'object',
      additionalProperties: false,
      required: ['mode', 'turnId'],
      properties: {
        mode: { type: 'string', enum: ['steer', 'queue'] },
        turnId: { type: 'string', minLength: 1, maxLength: 256 },
      },
    },
    mentions: sessionMentionsSchema,
    requestId: { type: 'string', format: 'uuid' },
  },
};
function readDefaultServerVersion(): string {
  for (const rel of ['../../../package.json', '../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
        version?: unknown;
      };
      if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch {
      /* try next candidate */
    }
  }
  return '0.0.0-dev';
}

export function buildServer({
  service,
  journal: journalInput,
  storage,
  events: eventsInput,
  eventBus: eventBusInput,
  providers,
  webRoot,
  logLevel,
  hub,
  node,
  tls,
  localBrowserApproval,
  policy,
  onEvent,
  suggestOrigin,
  plugins = [],
  pluginFailures = [],
  pluginManagement,
  version,
  isShuttingDown,
  publicBasePath,
  trustForwardedPrefix,
}: ServerDependencies) {
  const journal = asJournalStorage(journalInput);
  const normalizedPublicBasePath = normalizePublicBasePath(publicBasePath);
  const serverVersion = version?.trim() || readDefaultServerVersion();
  const allowedOrigins = normalizeAllowedOrigins(policy?.allowedOrigins);
  const serviceTokens = prepareServiceTokens(policy?.serviceTokens);
  const providerStore = providers ?? new ProviderStore(journal.directory, process.env);
  const app = Fastify({
    genReqId: () => randomUUID(),
    ...(tls && { https: tls }),
    logger: logLevel
      ? {
          level: logLevel,
          redact: ['req.headers.authorization', 'req.headers["x-pier-mcp-session-credential"]'],
          serializers: {
            // The search string can contain a user's topic. Keep routing and timing in access logs.
            req: (req) => ({
              method: req.method,
              url: req.url?.split('?', 1)[0],
              host: req.host,
              remoteAddress: req.ip,
            }),
          },
        }
      : false,
    bodyLimit: 512 * 1024,
    routerOptions: { maxParamLength: 256 },
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const startupPluginFailures: PluginLoadFailure[] = pluginFailures.map((failure) => {
    const target = failure.id ?? failure.module;
    return {
      ...failure,
      hint: failure.hint ?? formatPluginRemediationHint(target),
      stage: failure.stage ?? 'load',
    };
  });
  const routePluginFailures: PluginLoadFailure[] = [];
  for (const failure of startupPluginFailures) {
    app.log.warn(
      {
        pluginId: failure.id ?? null,
        module: failure.module,
        stage: failure.stage,
        error: failure.error,
        hint: failure.hint,
      },
      'pier.plugin.load_failed',
    );
  }
  const nativeDiagnostics = [
    'ai-pier.device.sync',
    'ai-pier.codex.transport',
    'ai-pier.codex.observation',
    'ai-pier.claude.native',
    'ai-pier.claude.stream',
  ].map((name) => {
    const source = channel(name);
    const listener = (event: unknown) =>
      app.log.warn({ source: name, event }, 'pier.native.diagnostic');
    source.subscribe(listener);
    return () => source.unsubscribe(listener);
  });
  const historyDiagnostics = channel('ai-pier.claude.history');
  const logHistory = (event: unknown) => app.log.debug({ event }, 'pier.claude.history');
  historyDiagnostics.subscribe(logHistory);
  nativeDiagnostics.push(() => historyDiagnostics.unsubscribe(logHistory));
  const operationDiagnostics = channel('ai-pier.operation');
  const logOperation = (event: unknown) => app.log.warn({ event }, 'pier.operation.unconfirmed');
  operationDiagnostics.subscribe(logOperation);
  nativeDiagnostics.push(() => operationDiagnostics.unsubscribe(logOperation));
  const deviceDiagnostics = channel('ai-pier.device.link');
  const logDevice = (event: unknown) => app.log.warn({ event }, 'pier.device.handshake_failed');
  deviceDiagnostics.subscribe(logDevice);
  nativeDiagnostics.push(() => deviceDiagnostics.unsubscribe(logDevice));
  const ownsEvents = !eventsInput && !storage?.events;
  const events = asEventStorage(
    eventsInput ?? storage?.events ?? new EventStore(journal.directory),
  );
  const ownsEventBus = !eventBusInput && !storage?.eventBus;
  const eventBus = eventBusInput ?? storage?.eventBus ?? createMemoryHubEventBus();
  const shutdown = new AbortController();
  const directory = new SessionDirectory(events, service, shutdown.signal, (list) =>
    annotateCatalog(list),
  );
  const localDeviceId = hub?.store.id ?? hostname();
  const localDeviceName = hub?.store.name ?? hostname();
  const localNodeRuntime = new NodePluginRuntime({
    deviceId: localDeviceId,
    deviceName: localDeviceName,
    stateDir: journal.directory,
    plugins,
    listRuntimeRoots: () => service.runtimeRoots(),
    log(level, msg, fields) {
      if (fields) app.log[level](fields, msg);
      else app.log[level](msg);
    },
  });
  const pluginAllowCallFrom = new Map<string, ReadonlySet<string>>();
  for (const plugin of plugins) {
    if (plugin?.id && plugin.allowPluginCallFrom?.length) {
      pluginAllowCallFrom.set(plugin.id, new Set(plugin.allowPluginCallFrom));
    }
  }
  hub?.bindEvents(events);
  node?.bindEvents(events, directory);
  node?.bindNodePlugins(localNodeRuntime);
  const publishBusMessage = (message: Parameters<HubEventBus['publish']>[0]) => {
    void eventBus.publish(message).catch((error) => {
      if (!shutdown.signal.aborted) {
        app.log.warn(
          { type: message.type, error: error instanceof Error ? error.message : String(error) },
          'pier.event_bus.publish_failed',
        );
      }
    });
  };
  const unsubscribeBusEvents = events.subscribe(({ event }) => {
    publishBusMessage({
      type: 'event.appended',
      cursor: event.cursor,
      ...(event.sessionId && { sessionId: event.sessionId }),
      ...(event.source && { source: event.source }),
    });
  });
  const unsubscribeBusDirectory = events.subscribeDirectoryChanges?.((revision) => {
    publishBusMessage({ type: 'catalog.changed', revision });
  });
  const unsubscribeBusDeviceStatus = hub?.onDeviceStatusChange(({ deviceId, online, ownerId }) => {
    publishBusMessage({
      type: 'device.status',
      deviceId,
      online,
      ...(ownerId && { ownerId }),
    });
  });
  // Register @fastify/websocket once at root scope so /api/device-link, /api/device-stream,
  // and plugin WebSocket routes share a single HTTP upgrade listener without double-routing.
  app.register(websocket, { options: { maxPayload: maxDeviceFrame } });
  const observer = new NativeObserver(events, service, app.log);
  app.addHook('onReady', async () => {
    if (ownsEventBus) await eventBus.init();
    const reclassified = await events.alignSourceAgents(service.sourceAgents);
    if (reclassified) app.log.info({ reclassified }, 'pier.sources.reclassified');
    observer.start();
  });
  app.addHook('preClose', async () => {
    shutdown.abort();
  });
  const expected = Buffer.from('Bearer ' + journal.token);
  const internalAgentSecret = randomBytes(32).toString('base64url');
  const internalAgentSecretBuf = Buffer.from(internalAgentSecret);
  const internalPrincipals = new Map<string, HubPrincipal>();
  const executeAgentTool = createAgentToolExecutor(app, journal.token, (context) => {
    const principal =
      context?.principal ??
      (context?.ownerId ? { id: context.ownerId, role: 'user' as const } : undefined);
    const baseHeaders: Record<string, string> = {
      'x-pier-internal-secret': internalAgentSecret,
      'x-pier-agent-tool': '1',
    };
    if (
      !principal ||
      (principal.role === 'admin' && principal.id === 'admin' && principal.metadata === undefined)
    ) {
      return { headers: baseHeaders };
    }
    const nonce = randomBytes(16).toString('base64url');
    internalPrincipals.set(nonce, principal);
    return {
      headers: {
        ...baseHeaders,
        'x-pier-internal-principal': nonce,
      },
      cleanup: () => {
        internalPrincipals.delete(nonce);
      },
    };
  });
  const registry = pluginServer(plugins, journal.token, {
    publicBasePath: normalizedPublicBasePath,
    trustForwardedPrefix,
  });
  const collectPluginFailures = async (): Promise<PluginLoadFailure[]> => {
    await localNodeRuntime.init();
    return [
      ...startupPluginFailures,
      ...localNodeRuntime.failures(),
      ...registry.failures(),
      ...routePluginFailures,
    ];
  };
  const watchEventUnsubscribes = new Set<() => void>();
  const workspaceChangeListeners = new Set<(ws: PluginWorkspaceInfo) => void>();
  let joinedHubId: string | undefined;
  function workspace(): PluginWorkspaceInfo {
    const sessionGroupingPluginId = registry.sessionGroupingPluginId();
    return {
      id: localDeviceId,
      role: joinedHubId ? 'node' : 'hub',
      ...(joinedHubId && { hubId: joinedHubId }),
      ...(sessionGroupingPluginId && { sessionGroupingPluginId }),
    };
  }
  let lastWorkspaceSnapshot = JSON.stringify(workspace());
  function applyWorkspaceInfo(hubId: string | undefined, notify: boolean) {
    joinedHubId = hubId;
    const next = workspace();
    const serialized = JSON.stringify(next);
    if (serialized === lastWorkspaceSnapshot) return;
    lastWorkspaceSnapshot = serialized;
    if (!notify) return;
    for (const listener of [...workspaceChangeListeners]) {
      try {
        listener(next);
      } catch (err) {
        app.log.warn(
          { code: err instanceof PierError ? err.code : 'plugin_workspace_listener_failed' },
          'pier.plugin.workspace_change_failed',
        );
      }
    }
  }
  async function syncWorkspaceInfo(notify: boolean): Promise<void> {
    if (!hub) return;
    applyWorkspaceInfo((await hub.store.joined())?.id, notify);
  }
  const unsubscribeStoreJoin = hub?.store.onJoinChange?.((joined) => {
    applyWorkspaceInfo(joined?.id, true);
  });
  const extensionRouteRegistrations: Array<{
    pluginId: string;
    register: (api: unknown) => void;
    allowUserPrincipals: boolean;
    authenticateRequest?: PluginRouteOptions['authenticateRequest'];
    allowRequestAs?: PluginRouteOptions['allowRequestAs'];
  }> = [];
  interface ActivePluginWsEntry {
    principal: PluginPrincipal;
    getDeviceId(): string | undefined;
    metadata?: Readonly<Record<string, unknown>>;
    revoke(code: number, reason: string): void;
  }
  interface ExtensionWebSocketRegistration {
    pluginId: string;
    path: string;
    fullUrl: string;
    handler: PierPluginWebSocketHandler;
    allowUserPrincipals: boolean;
    requireTicket: boolean;
    ticketQueryParam: string;
    resourceAction: PluginResourceAction;
    allowOfflineDevice: boolean;
    authorize?: PluginWebSocketOptions['authorize'];
    activeConnections: Set<ActivePluginWsEntry>;
  }
  const extensionWebSocketRegistrations: ExtensionWebSocketRegistration[] = [];
  const pluginWsRoutes = new Map<string, ExtensionWebSocketRegistration>();
  const activePluginWsConnections = new Set<ActivePluginWsEntry>();
  const wsConsumedTickets = new WeakMap<object, ConsumedPluginStreamTicket>();
  const pluginStreamTickets = new Map<string, ConsumedPluginStreamTicket>();
  const DEFAULT_WS_TICKET_TTL_MS = 30_000;
  const MAX_PENDING_WS_TICKETS = 4096;
  const forbiddenWsQueryTokenKeys = new Set([
    'token',
    'access_token',
    'auth',
    'authorization',
    'master_token',
    'session_token',
    'api_key',
    'apikey',
    'key',
  ]);
  const unsubscribeDeviceDisconnect = hub?.onDeviceDisconnect((disconnectedDeviceId) => {
    for (const entry of [...activePluginWsConnections]) {
      if (entry.getDeviceId() === disconnectedDeviceId) {
        entry.revoke(4001, 'device offline');
      }
    }
  });
  function pruneExpiredStreamTickets() {
    const now = Date.now();
    for (const [key, value] of pluginStreamTickets.entries()) {
      if (value.expiresAt <= now) pluginStreamTickets.delete(key);
    }
  }
  function normalizePluginWsPath(
    pluginId: string,
    rawPath: string,
  ): {
    apiPath: string;
    fullUrl: string;
  } {
    if (typeof rawPath !== 'string') {
      throw new PierError('invalid_request', 'WebSocket 路径必须是字符串。', 400);
    }
    const trimmed = rawPath.trim().replace(/^\/+/, '');
    if (
      !trimmed ||
      trimmed.includes('..') ||
      trimmed.includes('?') ||
      trimmed.includes('#') ||
      /\s/.test(trimmed) ||
      trimmed === 'web' ||
      trimmed.startsWith('web/')
    ) {
      throw new PierError('invalid_request', `无效的插件 WebSocket 路径: ${rawPath}`, 400);
    }
    const apiPath = `/plugins/${encodeURIComponent(pluginId)}/${trimmed}`;
    return { apiPath, fullUrl: '/api' + apiPath };
  }
  function issuePluginStreamTicket(
    pluginId: string,
    options?: PluginStreamTicketOptions,
  ): IssuedPluginStreamTicket {
    if (options?.request) {
      if (shareGrants.has(options.request as object)) {
        throw new PierError('share_scope_denied', '外部分享凭证无权签发数据流连接凭证。', 403);
      }
    }
    let principal: PluginPrincipal | undefined;
    if (options?.request) {
      principal = principals.get(options.request as object);
      if (!principal) {
        throw new PierError('unauthorized', '签发连接凭证需要已认证用户身份。', 401);
      }
    } else if (options?.principal) {
      if (
        !options.principal.id?.trim() ||
        (options.principal.role !== 'admin' && options.principal.role !== 'user')
      ) {
        throw new PierError('invalid_request', '无效的主体身份。', 400);
      }
      principal = { ...options.principal };
    } else {
      principal = { id: 'admin', role: 'admin' };
    }
    let metadata: Readonly<Record<string, unknown>> | undefined;
    if (options?.metadata !== undefined) {
      if (
        !options.metadata ||
        Object.getPrototypeOf(options.metadata) !== Object.prototype ||
        Buffer.byteLength(JSON.stringify(options.metadata)) > 16_384
      ) {
        throw new PierError(
          'invalid_request',
          'ticket metadata 须为不超过 16 KiB 的 JSON 对象。',
          400,
        );
      }
      metadata = Object.freeze(
        JSON.parse(JSON.stringify(options.metadata)) as Record<string, unknown>,
      );
    }
    const ttlMs =
      options?.ttlMs === undefined ? DEFAULT_WS_TICKET_TTL_MS : Math.trunc(options.ttlMs);
    if (!Number.isFinite(ttlMs) || ttlMs < 1_000 || ttlMs > DEFAULT_WS_TICKET_TTL_MS) {
      throw new PierError('invalid_request', 'ticket ttlMs 须为 1000 至 30000 毫秒。', 400);
    }
    pruneExpiredStreamTickets();
    if (pluginStreamTickets.size >= MAX_PENDING_WS_TICKETS) {
      throw new PierError('too_many_tickets', '待消费连接凭证数量已达上限。', 429);
    }
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const ticket = randomBytes(32).toString('base64url');
    pluginStreamTickets.set(ticket, {
      pluginId,
      principal,
      ...(options?.resource && { resource: { ...options.resource } }),
      ...(options?.deviceId && { deviceId: options.deviceId }),
      ...(metadata && { metadata }),
      issuedAt: now,
      expiresAt,
    });
    return {
      ticket,
      expiresAt: new Date(expiresAt).toISOString(),
      ttlMs,
    };
  }
  function consumePluginStreamTicket(
    pluginId: string,
    ticket: string,
  ): ConsumedPluginStreamTicket | undefined {
    if (!ticket || typeof ticket !== 'string') return undefined;
    const entry = pluginStreamTickets.get(ticket);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      pluginStreamTickets.delete(ticket);
      return undefined;
    }
    if (entry.pluginId !== pluginId) return undefined;
    pluginStreamTickets.delete(ticket);
    return entry;
  }
  function assertPluginCallScope(callerPluginId: string, targetPluginId: string) {
    if (callerPluginId === targetPluginId) return;
    if (pluginAllowCallFrom.get(targetPluginId)?.has(callerPluginId)) return;
    throw new PierError(
      'plugin_scope_denied',
      `插件 ${callerPluginId} 无权调用设备插件 ${targetPluginId}。`,
      403,
    );
  }
  async function assertPluginDeviceAccess(pluginId: string, request: unknown, deviceId: string) {
    if (request === undefined) return;
    if (shareGrants.has(request as object)) {
      throw new PierError('share_scope_denied', '外部分享凭证无权访问跨设备插件能力。', 403);
    }
    const principal = principals.get(request as object);
    if (!principal) {
      throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
    }
    if (principal.role === 'admin') return;
    if (deviceId === localDeviceId) {
      const ok = await authorizePluginResource(pluginId, request, 'write', {
        type: 'device',
        id: localDeviceId,
      });
      if (!ok) {
        throw new PierError('device_access_denied', '无权访问汇总中心本机设备。', 403);
      }
      return;
    }
    const target = await hub?.store.get(deviceId);
    if (!target) throw new PierError('device_not_found', '设备不存在。', 404);
    if (target.ownerId === principal.id) return;
    const ok = await authorizePluginResource(pluginId, request, 'write', {
      type: 'device',
      id: deviceId,
      ...(target.ownerId && { ownerId: target.ownerId }),
    });
    if (!ok) {
      throw new PierError('device_access_denied', '无权访问该设备。', 403);
    }
  }
  const attentionProviders: Array<{ pluginId: string; provider: PluginAttentionProvider }> = [];
  const routeOwner = Symbol('pier.plugin.route');
  const pluginRouteAuthenticators = new Map<
    string,
    { pluginId: string; authenticate: NonNullable<PluginRouteOptions['authenticateRequest']> }
  >();
  const pluginAuthenticated = new WeakMap<object, string>();
  const trustedCallers = new WeakMap<object, TrustedCallerSession>();
  const mcpRequests = new Map<string, number>();
  let mcpWindow = Date.now();
  const sessionCredentialHeader = 'x-pier-mcp-session-credential';
  function authenticateSessionMcp(req: FastifyRequest) {
    const credential = req.headers[sessionCredentialHeader];
    if (credential === undefined) return;
    const caller = typeof credential === 'string' && journal.sessionCredentials.resolve(credential);
    if (!caller) throw new PierError('unauthorized', '会话凭据无效。', 401);
    const route = req.method + ':' + req.routeOptions.url;
    const owner = (req.routeOptions.config as { [routeOwner]?: string })?.[routeOwner];
    if (owner === caller.restrictedPluginId) {
      if (caller.access === 'read' && req.method !== 'GET') {
        throw new PierError('forbidden', '只读会话凭据不允许执行写操作。', 403);
      }
      pluginAuthenticated.set(req, caller.restrictedPluginId);
    } else if (route !== 'GET:/api/agent/tools' && route !== 'POST:/api/agent/tools/:toolName') {
      throw new PierError('forbidden', '会话凭据仅允许访问所属插件。', 403);
    }
    if (!isInternalAgentToolRequest(req.headers)) {
      const now = Date.now();
      if (now - mcpWindow >= 60_000) {
        mcpRequests.clear();
        mcpWindow = now;
      }
      const count = (mcpRequests.get(caller.requestId) ?? 0) + 1;
      if (count > 120) throw new PierError('rate_limited', '会话工具请求过于频繁。', 429);
      mcpRequests.set(caller.requestId, count);
    }
    trustedCallers.set(req, caller);
  }
  const humanSendListeners = new Set<(sessionId: string) => void>();
  const humanSendLifecycleListeners = new Set<(event: HumanSendLifecycleEvent) => void>();
  function emitHumanSend(event: HumanSendLifecycleEvent) {
    for (const listener of [...humanSendLifecycleListeners]) {
      try {
        listener(event);
      } catch {
        app.log.warn(
          { sessionId: event.sessionId, requestId: event.requestId, phase: event.phase },
          'pier.plugin.human_send_hook_failed',
        );
      }
    }
  }
  const sessionCreatedListeners = new Set<
    (info: {
      sessionId: string;
      agent: Agent;
      cwd: string;
      deviceId?: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      pluginData?: Record<string, unknown>;
    }) => void | Promise<void>
  >();
  const creationHooks: Array<{ pluginId: string; hook: SessionCreationHook }> = [];
  function localCreation(
    req: FastifyRequest,
    input: {
      agent: Agent;
      cwd: string;
      text: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      settings?: ReplySettings;
    },
    pluginData?: Record<string, unknown>,
  ) {
    if (
      !pluginData ||
      input.pierMcp ||
      principals.get(req)?.role !== 'admin' ||
      isInternalAgentToolRequest(req.headers) ||
      !service.creationCapabilities(input.agent).pierMcp
    )
      return;
    let result: { text: string; restrictedPluginId: string; pierMcp: PierMcpAccess } | undefined;
    const readOnly =
      input.pierMcp === 'read' || isReadOnlyPermissionMode(input.settings?.permissionMode);
    for (const { pluginId, hook } of creationHooks) {
      const contribution = hook({
        requestId: input.requestId,
        agent: input.agent,
        cwd: input.cwd,
        text: input.text,
        pluginData,
      });
      if (!contribution?.restrictedMcp) continue;
      if (result) throw new PierError('plugin_conflict', '会话只能启用一个受限插件。', 409);
      result = {
        text: contribution.text,
        restrictedPluginId: pluginId,
        pierMcp: readOnly ? 'read' : 'read-write',
      };
    }
    return result;
  }
  const createPromptContributors: Array<
    (input: {
      text: string;
      pierMcp?: PierMcpAccess;
      pluginData?: Record<string, unknown>;
      request?: unknown;
    }) => Promise<string> | string
  > = [];
  const sendPromptContributors: Array<
    (input: {
      sessionId: string;
      text: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      isHumanSend: boolean;
    }) =>
      | Promise<{ text: string; onDelivered?(): void | Promise<void> }>
      | { text: string; onDelivered?(): void | Promise<void> }
  > = [];

  async function applyCreatePromptContributors(
    text: string,
    pierMcp: PierMcpAccess | undefined,
    pluginData: Record<string, unknown> | undefined,
    request?: unknown,
  ): Promise<string> {
    if (pluginData !== undefined) {
      const invalid = () =>
        new PierError('invalid_request', 'pluginData must be a JSON object within 64 KiB', 400);
      if (!pluginData || Object.getPrototypeOf(pluginData) !== Object.prototype) throw invalid();
      try {
        const json = JSON.stringify(pluginData, (_key, value) => {
          if (
            (typeof value === 'number' && !Number.isFinite(value)) ||
            ['function', 'symbol', 'bigint'].includes(typeof value)
          )
            throw invalid();
          return value;
        });
        if (Buffer.byteLength(json) > 65536) throw invalid();
      } catch {
        throw invalid();
      }
    }

    let next = text;
    for (const contributor of createPromptContributors) {
      next = await contributor({ text: next, pierMcp, pluginData, request });
    }
    return next;
  }

  async function applySendPromptContributors(input: {
    sessionId: string;
    text: string;
    requestId: string;
    pierMcp?: PierMcpAccess;
    isHumanSend: boolean;
  }): Promise<{ text: string; onDelivered: Array<() => void | Promise<void>> }> {
    if (!sendPromptContributors.length) return { text: input.text, onDelivered: [] };
    let next = input.text;
    const onDelivered: Array<() => void | Promise<void>> = [];
    for (const contributor of sendPromptContributors) {
      const result = await contributor({ ...input, text: next });
      next = result.text;
      if (result.onDelivered) onDelivered.push(result.onDelivered);
    }
    return { text: next, onDelivered };
  }

  async function notifySessionCreated(info: {
    sessionId: string;
    agent: Agent;
    cwd: string;
    deviceId?: string;
    requestId: string;
    pierMcp?: PierMcpAccess;
    pluginData?: Record<string, unknown>;
  }) {
    for (const listener of [...sessionCreatedListeners]) {
      try {
        await listener(info);
      } catch (err) {
        app.log.warn(
          {
            code: err instanceof PierError ? err.code : 'session_created_failed',
            sessionId: info.sessionId,
            requestId: info.requestId,
          },
          'pier.plugin.session_created_failed',
        );
        throw new PierError(
          'plugin_binding_failed',
          '原生会话已创建，插件写入失败。请按操作标识核对回执。',
          500,
        );
      }
    }
  }

  function isInternalAgentToolRequest(headers: Record<string, unknown>): boolean {
    const rawSecret = headers['x-pier-internal-secret'];
    const rawFlag = headers['x-pier-agent-tool'];
    if (typeof rawSecret !== 'string' || rawFlag !== '1') return false;
    const provided = Buffer.from(rawSecret);
    return (
      provided.length === internalAgentSecretBuf.length &&
      timingSafeEqual(provided, internalAgentSecretBuf)
    );
  }

  function isInternalRequestAsOrigin(headers: Record<string, unknown>): boolean {
    const rawSecret = headers['x-pier-internal-secret'];
    const rawOrigin = headers['x-pier-internal-origin'];
    if (typeof rawSecret !== 'string' || (rawOrigin !== 'human' && rawOrigin !== 'automation'))
      return false;
    const provided = Buffer.from(rawSecret);
    return (
      provided.length === internalAgentSecretBuf.length &&
      timingSafeEqual(provided, internalAgentSecretBuf)
    );
  }

  function isInternalAutomationRequest(headers: Record<string, unknown>): boolean {
    const rawSecret = headers['x-pier-internal-secret'];
    const rawOrigin = headers['x-pier-internal-origin'];
    if (typeof rawSecret !== 'string' || rawOrigin !== 'automation') return false;
    const provided = Buffer.from(rawSecret);
    return (
      provided.length === internalAgentSecretBuf.length &&
      timingSafeEqual(provided, internalAgentSecretBuf)
    );
  }

  const allowedRequestAsRouteTemplates = new Set<string>([
    'GET:/api/workspace/devices',
    'GET:/api/sessions/:id',
    'POST:/api/sessions/:id/approvals/inspect',
    'POST:/api/sessions/:id/approvals/decision',
    'POST:/api/sessions/:id/questions/answer',
    'POST:/api/sessions/:id/messages',
    'POST:/api/workspace/sessions',
    'GET:/api/operations/:requestId',
    'GET:/api/attention',
  ]);

  const requestAsAllowlist: Array<{ method: string; pattern: RegExp }> = [
    { method: 'GET', pattern: /^\/api\/workspace\/devices$/ },
    { method: 'GET', pattern: /^\/api\/sessions\/[^/]+$/ },
    { method: 'POST', pattern: /^\/api\/sessions\/[^/]+\/approvals\/inspect$/ },
    { method: 'POST', pattern: /^\/api\/sessions\/[^/]+\/approvals\/decision$/ },
    { method: 'POST', pattern: /^\/api\/sessions\/[^/]+\/questions\/answer$/ },
    { method: 'POST', pattern: /^\/api\/sessions\/[^/]+\/messages$/ },
    { method: 'POST', pattern: /^\/api\/workspace\/sessions$/ },
    { method: 'GET', pattern: /^\/api\/operations\/[^/]+$/ },
    { method: 'GET', pattern: /^\/api\/attention$/ },
  ];

  function compilePluginRoutePattern(routeUrl: string): RegExp {
    const escaped = routeUrl
      .split('/')
      .map((segment) =>
        segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      )
      .join('/');
    return new RegExp('^' + escaped + '$');
  }

  function assertAllowedRequestAsRoute(method: string, rawUrl: string): string {
    if (
      typeof rawUrl !== 'string' ||
      !rawUrl.startsWith('/api/') ||
      rawUrl.startsWith('//') ||
      /[\r\n\0\\#]/.test(rawUrl)
    ) {
      throw new PierError('forbidden', '此接口不在插件后台调用白名单内。', 403);
    }
    const rawPath = rawUrl.split('?', 1)[0];
    if (rawPath.includes('..') || rawPath.includes('//') || /%2f|%5c/i.test(rawPath)) {
      throw new PierError('forbidden', '此接口路径不合法或不在白名单内。', 403);
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://pier.local');
    } catch {
      throw new PierError('forbidden', '此接口不在插件后台调用白名单内。', 403);
    }
    if (parsed.origin !== 'http://pier.local') {
      throw new PierError('forbidden', '此接口不在插件后台调用白名单内。', 403);
    }
    const upperMethod = method.toUpperCase();
    const allowed = requestAsAllowlist.some(
      (rule) => rule.method === upperMethod && rule.pattern.test(parsed.pathname),
    );
    if (!allowed) {
      throw new PierError('forbidden', '此接口不在插件后台调用白名单内。', 403);
    }
    return parsed.pathname + parsed.search;
  }

  function compileEventTypeMatcher(types: readonly string[]): (type: string) => boolean {
    if (!Array.isArray(types)) {
      throw new PierError('invalid_request', 'watchEvents.types 必须是字符串数组。', 400);
    }
    const exact = new Set<string>();
    const prefixes: string[] = [];
    for (const raw of types) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const item = raw.trim();
      if (item === '*') return () => true;
      if (item.endsWith('*')) prefixes.push(item.slice(0, -1));
      else exact.add(item);
    }
    return (type: string) => exact.has(type) || prefixes.some((prefix) => type.startsWith(prefix));
  }

  async function applyRememberedPermissionMode(
    sessionId: string,
    replySelection?: ReplySettings,
  ): Promise<ReplySettings | undefined> {
    const lock = await journal.sessionPermissionLock(sessionId);
    if (lock) {
      if (replySelection?.permissionMode) {
        return isPermissionModeWithinCeiling(replySelection.permissionMode, lock.maxPermissionMode)
          ? replySelection
          : { ...replySelection, permissionMode: lock.maxPermissionMode };
      }
      const remembered = await journal.sessionPermissionMode(sessionId);
      const effective =
        remembered && isPermissionModeWithinCeiling(remembered, lock.maxPermissionMode)
          ? remembered
          : lock.maxPermissionMode;
      return { ...replySelection, permissionMode: effective };
    }
    if (replySelection?.permissionMode) return replySelection;
    const remembered = await journal.sessionPermissionMode(sessionId);
    if (!remembered) return replySelection;
    return { ...replySelection, permissionMode: remembered };
  }

  async function enforceMessagePermissionCeiling(
    sessionId: string,
    settings: ReplySettings | undefined,
    delivery?: TurnDelivery,
  ): Promise<ReplySettings | undefined> {
    const lock = await journal.sessionPermissionLock(sessionId);
    if (!lock) {
      return delivery ? settings : applyRememberedPermissionMode(sessionId, settings);
    }
    if (settings?.permissionMode) {
      if (!isPermissionModeWithinCeiling(settings.permissionMode, lock.maxPermissionMode)) {
        throw new PierError(
          'permission_locked',
          '该会话已锁定权限上限，禁止超出锁定权限模式。',
          403,
        );
      }
      return settings;
    }
    if (delivery) return settings;
    const remembered = await journal.sessionPermissionMode(sessionId);
    const enforcedMode =
      remembered && isPermissionModeWithinCeiling(remembered, lock.maxPermissionMode)
        ? remembered
        : lock.maxPermissionMode;
    return { ...settings, permissionMode: enforcedMode };
  }

  function applySessionIsolation(session: Session, meta?: SessionIsolationMetadata): Session {
    if (!meta) return session;
    const visibility =
      session.visibility === 'hidden' || meta.visibility === 'hidden' ? 'hidden' : meta.visibility;
    const ephemeral = session.ephemeral === true || meta.ephemeral === true;
    return {
      ...session,
      visibility,
      ...(ephemeral && { ephemeral: true }),
    };
  }

  function annotateSession(
    session: Session,
    isolations: ReadonlyMap<string, SessionIsolationMetadata>,
    locks: ReadonlyMap<string, SessionPermissionLock>,
    titles: ReadonlyMap<string, string>,
  ): Session {
    const meta = isolations.get(session.id);
    const lock = locks.get(session.id);
    const customTitle = titles.get(session.id);
    if (!meta && !lock && customTitle === undefined) return session;
    return {
      ...applySessionIsolation(session, meta),
      ...(customTitle !== undefined && { title: customTitle, customTitle }),
      ...(lock && { maxPermissionMode: lock.maxPermissionMode }),
    };
  }

  async function annotateCatalog<T extends SessionList>(list: T): Promise<T> {
    const [isolations, locks, titles] = await Promise.all([
      journal.allSessionIsolations(),
      journal.allSessionPermissionLocks(),
      journal.allSessionTitles(),
    ]);
    if (!isolations.size && !locks.size && !titles.size) return list;
    return {
      ...list,
      sessions: list.sessions.map((s) => annotateSession(s, isolations, locks, titles)),
    };
  }

  async function annotateSingleSession(
    sessionId: string,
    session: Session,
    archiveScope?: string,
  ): Promise<Session> {
    const [meta, lock, customTitle, archived] = await Promise.all([
      journal.sessionIsolation(sessionId),
      journal.sessionPermissionLock(sessionId),
      journal.sessionTitle(sessionId),
      archiveScope !== undefined && journal.isSessionArchived(sessionId, archiveScope),
    ]);
    if (!meta && !lock && customTitle === undefined && !archived) return session;
    return {
      ...applySessionIsolation(session, meta),
      ...(archived && { archived: true }),
      ...(customTitle !== undefined && { title: customTitle, customTitle }),
      ...(lock && { maxPermissionMode: lock.maxPermissionMode }),
    };
  }

  async function withRememberedPermission(
    sessionId: string,
    detail: Detail,
    archiveScope?: string,
  ): Promise<Detail> {
    const [replySelection, session] = await Promise.all([
      applyRememberedPermissionMode(sessionId, detail.replySelection),
      annotateSingleSession(sessionId, detail.session, archiveScope),
    ]);
    if (replySelection === detail.replySelection && session === detail.session) return detail;
    return { ...detail, replySelection, session };
  }

  async function readRecordedOperation(requestId: string) {
    if (service instanceof FederatedService) {
      const remote = await service.remoteOperation(requestId);
      if (remote) return remote;
    }
    return journal.operation(requestId, (id, cwd) =>
      service instanceof FederatedService
        ? service.authorizeRecordAsync(id, cwd)
        : service.authorizeRecord(id, cwd),
    );
  }

  async function sendSystemCallbackMessage(
    sessionId: string,
    text: string,
    requestId: string,
  ): Promise<Receipt> {
    const effectiveSettings = await applyRememberedPermissionMode(sessionId, undefined);
    if (service instanceof FederatedService && parseRemote(sessionId)) {
      return (await service.dispatchRemote(sessionId, 'message', requestId, {
        text,
        ...(effectiveSettings && { settings: effectiveSettings }),
      })) as Receipt;
    }
    if (await hub?.store.operationRoute(requestId)) {
      throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
    }
    const { cwd, agent, deliver } = await service.prepareSend(
      sessionId,
      text,
      undefined,
      effectiveSettings,
      requestId,
    );
    return journal.dispatch(
      sessionId,
      text,
      requestId,
      () =>
        deliver((update) => {
          void events.stream({ id: sessionId, cwd, agent }, requestId, update);
        }),
      { cwd, kind: 'message', ...(effectiveSettings && { settings: effectiveSettings }) },
    );
  }

  const extensionHost: PluginServerHost = {
    stateDir: journal.directory,
    ...(storage?.pluginDatabase && { database: storage.pluginDatabase }),
    workspace,
    onWorkspaceChange(listener) {
      workspaceChangeListeners.add(listener);
      return () => {
        workspaceChangeListeners.delete(listener);
      };
    },
    captureSubject(request) {
      if (
        !request ||
        typeof request !== 'object' ||
        shareGrants.has(request) ||
        pluginAuthenticated.has(request) ||
        assetScopedRequests.has(request)
      ) {
        return undefined;
      }
      const principal = principals.get(request);
      if (!principal) return undefined;
      return {
        id: principal.id,
        role: principal.role,
        ...(principal.metadata !== undefined && {
          metadata: structuredClone(principal.metadata),
        }),
      };
    },
    async requestAs<T = unknown>(
      subject: PluginSubject,
      input: {
        origin: 'human' | 'automation';
        method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
        url: string;
        payload?: object;
      },
    ): Promise<T> {
      if (
        !subject ||
        typeof subject !== 'object' ||
        typeof subject.id !== 'string' ||
        !subject.id.trim() ||
        (subject.role !== 'admin' && subject.role !== 'user')
      ) {
        throw new PierError('invalid_request', '插件主体引用无效。', 400);
      }
      if (input.origin !== 'human' && input.origin !== 'automation') {
        throw new PierError('invalid_request', '插件请求来源标识无效。', 400);
      }
      const targetUrl = assertAllowedRequestAsRoute(input.method, input.url);
      const nonce = randomBytes(16).toString('base64url');
      internalPrincipals.set(nonce, {
        id: subject.id,
        role: subject.role,
        ...(subject.metadata !== undefined && { metadata: structuredClone(subject.metadata) }),
      });
      try {
        const res = await app.inject({
          method: input.method,
          url: targetUrl,
          ...(input.payload !== undefined && { payload: input.payload }),
          headers: {
            authorization: 'Bearer ' + journal.token,
            'x-pier-internal-secret': internalAgentSecret,
            'x-pier-internal-principal': nonce,
            'x-pier-internal-origin': input.origin,
          },
        });
        if (res.statusCode >= 400) {
          let bodyError: { error?: { code?: string; message?: string } } | undefined;
          try {
            bodyError = res.json();
          } catch {
            /* ignore non-JSON error payload */
          }
          throw new PierError(
            bodyError?.error?.code || 'request_failed',
            bodyError?.error?.message || `内部请求失败（HTTP ${res.statusCode}）`,
            res.statusCode,
          );
        }
        return res.json<T>();
      } finally {
        internalPrincipals.delete(nonce);
      }
    },
    watchEvents(options, consume) {
      const matchesType = compileEventTypeMatcher(options.types);
      const epoch = events.epoch;
      let closed = false;
      let pumping = false;
      let dirty = false;
      let initialized = false;
      let cursor = 0;
      let firstSeenLiveCursor: number | undefined;
      let needsResetNotice = false;
      let initBoundsPromise: Promise<{ first: number; last: number }> | undefined;
      if (options.after !== undefined) {
        if (options.after.epoch !== epoch) {
          initBoundsPromise = events.bounds();
          needsResetNotice = true;
        } else {
          cursor = options.after.cursor;
          initialized = true;
        }
      } else {
        initBoundsPromise = events.bounds();
      }
      const pump = async () => {
        if (closed || pumping) {
          dirty = true;
          return;
        }
        pumping = true;
        try {
          do {
            dirty = false;
            if (!initialized) {
              let bounds: { first: number; last: number };
              try {
                bounds = await (initBoundsPromise ?? (initBoundsPromise = events.bounds()));
              } catch (err) {
                initBoundsPromise = undefined;
                throw err;
              }
              if (closed) return;
              cursor =
                firstSeenLiveCursor !== undefined
                  ? Math.min(bounds.last, firstSeenLiveCursor - 1)
                  : bounds.last;
              initialized = true;
            }
            if (needsResetNotice) {
              needsResetNotice = false;
              await consume({ epoch, cursor, reset: true, events: [] });
              if (closed) return;
            }
            while (!closed) {
              const page = await events.replay(cursor);
              if (page.reset !== undefined) {
                const nextCursor = page.reset;
                await consume({ epoch, cursor: nextCursor, reset: true, events: [] });
                cursor = nextCursor;
                if (closed) return;
                continue;
              }
              if (!page.rows.length) break;
              const nextCursor = page.rows.at(-1)!.event.cursor;
              const matched = page.rows
                .map((row) => row.event)
                .filter((event) => matchesType(event.type));
              if (matched.length) {
                await consume({ epoch, cursor: nextCursor, reset: false, events: matched });
                if (closed) return;
              }
              cursor = nextCursor;
              if (page.rows.length < 128) break;
            }
          } while (!closed && dirty);
        } catch (err) {
          app.log.warn(
            { code: err instanceof PierError ? err.code : 'plugin_watch_events_failed' },
            'pier.plugin.watch_events_failed',
          );
        } finally {
          pumping = false;
          if (!closed && dirty) queueMicrotask(() => void pump());
        }
      };
      const wakeFromCursor = (eventCursor?: number) => {
        if (closed) return;
        if (eventCursor !== undefined) {
          if (!initialized && firstSeenLiveCursor === undefined) {
            firstSeenLiveCursor = eventCursor;
          }
          if (initialized && eventCursor <= cursor) return;
        }
        dirty = true;
        if (!pumping) queueMicrotask(() => void pump());
      };
      const unsubscribeStore = events.subscribe(({ event }) => wakeFromCursor(event.cursor));
      const unsubscribeBus = eventBus.subscribe((message) => {
        if (message.type === 'event.appended') {
          wakeFromCursor(message.cursor);
        }
      });
      const stop = () => {
        if (closed) return;
        closed = true;
        unsubscribeStore();
        unsubscribeBus();
        watchEventUnsubscribes.delete(stop);
      };
      watchEventUnsubscribes.add(stop);
      if (options.after !== undefined) {
        queueMicrotask(() => void pump());
      } else {
        // Resolve baseline bounds promptly so later events only replay from subscription time.
        void initBoundsPromise?.then(
          (bounds) => {
            if (closed || initialized) return;
            cursor =
              firstSeenLiveCursor !== undefined
                ? Math.min(bounds.last, firstSeenLiveCursor - 1)
                : bounds.last;
            initialized = true;
            if (dirty && !pumping) queueMicrotask(() => void pump());
          },
          () => {
            initBoundsPromise = undefined;
          },
        );
      }
      return stop;
    },
    listProviders() {
      return providerStore.list();
    },
    listRuntimeRoots() {
      return service.runtimeRoots();
    },
    authorizeDirectory(cwd) {
      service.authorizeDirectory(cwd);
    },
    onPluginEvent(listener) {
      return events.subscribe(({ event }) => {
        if (event.source !== 'plugin') return;
        listener(event);
      });
    },
    onEvent(listener) {
      return events.subscribe(({ cwd, event }) => {
        if (event.source === 'plugin') return;
        try {
          listener(event, { cwd });
        } catch (err) {
          app.log.warn(
            { code: err instanceof PierError ? err.code : 'plugin_event_failed' },
            'pier.plugin.event_failed',
          );
        }
      });
    },
    onHumanSend(listener) {
      humanSendListeners.add(listener);
      return () => humanSendListeners.delete(listener);
    },
    onHumanSendLifecycle(listener) {
      humanSendLifecycleListeners.add(listener);
      return () => humanSendLifecycleListeners.delete(listener);
    },
    async readOperation(requestId) {
      try {
        const { sessionId, state, receipt, error } = await readRecordedOperation(requestId);
        return {
          requestId,
          sessionId,
          state,
          ...(receipt && { receipt }),
          ...(error && { error }),
        };
      } catch (error) {
        if (error instanceof PierError && error.code === 'operation_not_found') return undefined;
        throw error;
      }
    },
    onSessionCreated(listener) {
      sessionCreatedListeners.add(listener);
      return () => sessionCreatedListeners.delete(listener);
    },
    registerCreatePromptContributor(contributor) {
      createPromptContributors.push(contributor);
    },
    registerSendPromptContributor(contributor) {
      sendPromptContributors.push(contributor);
    },
    notifyWorkspaceChange() {
      void events.notifyDirectoryChange().catch((err) => {
        app.log.warn(
          { error: err instanceof Error ? err.message : String(err) },
          'pier.plugin.directory_notify_failed',
        );
      });
    },
    async listSessions() {
      return directory.read();
    },
    async readSession(sessionId, recentTurns = 1) {
      const detail = await events.read(sessionId, () =>
        service.read(sessionId, { recentTurns, toolBodies: 'on-demand' }),
      );
      return withRememberedPermission(sessionId, detail);
    },
    async readSessionConfiguration(sessionId) {
      const { session, provider, replySelection, canConfigureReply } = await service.read(
        sessionId,
        { recentTurns: 1, toolBodies: 'on-demand' },
      );
      // Some runtimes expose the current selection only in the model catalog.
      let catalogSelection: ReplySettings | undefined;
      if (canConfigureReply && !replySelection?.model) {
        try {
          catalogSelection = (await service.replyModels(sessionId)).current;
        } catch (error) {
          if (
            !(error instanceof PierError) ||
            !['reply_settings_unavailable', 'read_only', 'session_read_only'].includes(error.code)
          ) {
            throw error;
          }
        }
      }
      const merged: ReplySettings | undefined =
        catalogSelection || replySelection ? { ...catalogSelection, ...replySelection } : undefined;
      const current = await applyRememberedPermissionMode(sessionId, merged);
      const annotatedSession = await annotateSingleSession(sessionId, session);
      return { session: annotatedSession, provider, replySelection: current };
    },
    creationCapabilities(agent, deviceId) {
      const localDeviceId = hub?.store.id ?? hostname();
      const isTargetRemote = Boolean(deviceId && deviceId !== localDeviceId);
      if (isTargetRemote) {
        return {
          pierMcp: Boolean(hub?.pierCreationSources(deviceId!).some((s) => s.agent === agent)),
        };
      }
      return service.creationCapabilities(agent);
    },
    permissionModes(agent, deviceId) {
      const localDeviceId = hub?.store.id ?? hostname();
      const isTargetRemote = Boolean(deviceId && deviceId !== localDeviceId);
      if (isTargetRemote) {
        if (!(service instanceof FederatedService)) {
          throw new PierError('device_not_found', '设备不存在。', 404);
        }
        return service.remotePermissionModes(deviceId!, agent);
      }
      return service.permissionModes(agent);
    },
    sendSystemMessage(sessionId, text, requestId) {
      return sendSystemCallbackMessage(sessionId, text, requestId);
    },
    log(level, msg, fields) {
      if (fields) app.log[level](fields, msg);
      else app.log[level](msg);
    },
  };
  const unsubscribeOnEvent = onEvent
    ? events.subscribe(({ cwd, event }) => {
        void (async () => {
          const sessionOwner = event.sessionId
            ? await resolveSessionOwner(hub, event.sessionId)
            : {};
          const ownerId = event.ownerId ?? sessionOwner.ownerId;
          await onEvent(event, {
            cwd,
            ...(sessionOwner.deviceId && { deviceId: sessionOwner.deviceId }),
            ...(ownerId && { ownerId }),
            ...(event.pluginId && { pluginId: event.pluginId }),
          });
        })().catch((err) => {
          app.log.warn(
            { error: err instanceof Error ? err.message : String(err) },
            'pier.hub.event_listener_failed',
          );
        });
      })
    : undefined;
  // The opaque preview frame renders vetted DOM instructions. Only its dedicated worker runs guest JS.
  const appPolicy =
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'self'; frame-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
  const previewPolicies = new Map([
    [
      '/assets/pier-html/frame.html',
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
    ],
    ['/assets/pier-html/worker.js', "default-src 'none'; script-src 'wasm-unsafe-eval'"],
    [
      '/assets/pier-artifact-sandbox.html',
      "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
    ],
  ]);
  app.addHook('onRequest', async (req, reply) => {
    authenticateSessionMcp(req);
    reply
      .header('X-Request-Id', req.id)
      .header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Content-Type-Options', 'nosniff')
      .header(
        'Content-Security-Policy',
        previewPolicies.get(req.url.split('?', 1)[0]) ?? appPolicy,
      );
    const originCheck = checkRequestOrigin(req, allowedOrigins);
    if (originCheck.corsOrigin) {
      reply
        .header('Access-Control-Allow-Origin', originCheck.corsOrigin)
        .header('Access-Control-Allow-Credentials', 'true')
        .header('Access-Control-Expose-Headers', 'ETag, X-Request-Id')
        .header('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS' && req.url.startsWith('/api/')) {
      if (!originCheck.allowed) {
        throw new PierError('origin_denied', '请求来源未在允许列表中。', 403);
      }
      if (
        originCheck.corsOrigin &&
        req.headers['access-control-request-private-network'] === 'true'
      ) {
        reply.header('Access-Control-Allow-Private-Network', 'true');
      }
      reply
        .header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
        .header(
          'Access-Control-Allow-Headers',
          'Authorization, Content-Type, If-None-Match, Last-Event-ID, X-Request-Id',
        )
        .header('Access-Control-Max-Age', '600');
      return reply.code(204).send();
    }
  });
  app.setErrorHandler((error, req, reply) => {
    const native = error instanceof PierError;
    const validation =
      !native &&
      error instanceof Error &&
      'statusCode' in error &&
      typeof error.statusCode === 'number' &&
      error.statusCode >= 400 &&
      error.statusCode < 500;
    const status = native ? error.status : validation ? Number(error.statusCode) : 500;
    const code = native ? error.code : validation ? 'invalid_request' : 'internal_error';
    req.log.warn(
      {
        code,
        status,
        route: req.routeOptions.url,
        ...(status === 500 && error instanceof Error
          ? { location: error.stack?.split('\n').slice(1, 4).join('\n') }
          : {}),
      },
      'pier.request.failed',
    );
    reply.status(status).send({
      error: {
        code,
        message: native ? error.message : validation ? '请求格式无效' : '服务内部错误',
      },
      requestId: req.id,
    });
  });
  // Standard unauthenticated read-only liveness & readiness probes for containers / load balancers.
  app.get('/healthz', async () => ({
    ok: true,
    status: 'alive',
    version: serverVersion,
  }));
  app.get('/readyz', async (_req, reply) => {
    const draining = shutdown.signal.aborted || Boolean(isShuttingDown?.());
    if (draining) {
      return reply.code(503).send({ ok: false, status: 'shutting_down' });
    }
    const storageReady = storage
      ? await storage.ping()
      : (await journal.ping()) && (hub ? await hub.store.ping() : true) && (await events.ping());
    if (!storageReady) {
      return reply.code(503).send({ ok: false, status: 'not_ready' });
    }
    return { ok: true, status: 'ready' };
  });
  if (hub) {
    app.post<{ Body: { code: string; deviceId: string; name: string; token: string } }>(
      '/api/device-pair',
      {
        bodyLimit: 2048,
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['code', 'deviceId', 'name', 'token'],
            properties: {
              code: { type: 'string', pattern: accessLinkPattern },
              token: { type: 'string', pattern: accessLinkPattern },
              deviceId: { type: 'string', format: 'uuid' },
              name: { type: 'string', minLength: 1, maxLength: 128 },
            },
          },
        },
      },
      async (req) => {
        const result = await hub.store.redeem(
          req.body.code,
          req.body.deviceId,
          req.body.name,
          req.body.token,
        );
        if (hub.busy(req.body.deviceId)) hub.disconnect(req.body.deviceId);
        return result;
      },
    );
    app.post<{ Body: { deviceId: string; name: string; token: string; ownerId?: string } }>(
      '/api/device-enroll',
      {
        bodyLimit: 4096,
        schema: { body: deviceEnrollBodySchema },
      },
      async (req) => {
        const header = req.headers.authorization ?? '';
        const authBuf = Buffer.from(header);
        const isMaster = authBuf.length === expected.length && timingSafeEqual(authBuf, expected);
        const isAdmin = isMaster || matchesServiceToken(header, serviceTokens);
        const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
        let ownerId: string | undefined;
        let deviceName = req.body.name;
        if (isAdmin) {
          ownerId = req.body.ownerId;
        } else if (policy?.authenticateEnroll) {
          const enrolled = await policy.authenticateEnroll({
            request: req,
            bearerToken: bearer || undefined,
            deviceId: req.body.deviceId,
            name: req.body.name,
          });
          if (!enrolled?.ownerId?.trim()) {
            throw new PierError('unauthorized', '设备登录凭证无效。', 401);
          }
          ownerId = enrolled.ownerId.trim();
          if (enrolled.name?.trim()) deviceName = enrolled.name.trim();
        } else {
          throw new PierError('unauthorized', '当前服务未启用直接登录入网或凭证无效。', 401);
        }
        const result = await hub.store.enroll(
          req.body.deviceId,
          deviceName,
          req.body.token,
          ownerId,
        );
        if (hub.busy(req.body.deviceId)) hub.disconnect(req.body.deviceId);
        return {
          ...result,
          deviceId: req.body.deviceId,
          name: deviceName.trim(),
        };
      },
    );
    const pendingDeviceStreamByReq = new WeakMap<object, PendingDeviceStream>();
    app.register(async (wsScope) => {
      wsScope.get(
        '/api/device-link',
        {
          websocket: true,
          onRequest: async (req) => {
            const id = req.headers['x-pier-device'];
            const auth = req.headers.authorization;
            if (
              typeof id !== 'string' ||
              !auth?.startsWith('Bearer ') ||
              !(await hub.store.authorized(id, auth.slice(7)))
            )
              throw new PierError('unauthorized', '设备凭证无效。', 401);
            if (await hub.store.joined())
              throw new PierError('node_not_hub', '此设备不是汇总中心。', 409);
            if (hub.busy(id)) throw new PierError('device_connected', '此设备已有连接。', 409);
          },
        },
        (socket, req) => {
          void hub.attach(String(req.headers['x-pier-device']), socket, executeAgentTool);
        },
      );
      wsScope.get(
        '/api/device-stream',
        {
          websocket: true,
          onRequest: async (req) => {
            const id = req.headers['x-pier-device'];
            const auth = req.headers.authorization;
            if (
              typeof id !== 'string' ||
              !auth?.startsWith('Bearer ') ||
              !(await hub.store.authorized(id, auth.slice(7)))
            )
              throw new PierError('unauthorized', '设备凭证无效。', 401);
            if (await hub.store.joined())
              throw new PierError('node_not_hub', '此设备不是汇总中心。', 409);
            if (!req.ws)
              throw new PierError('upgrade_required', '此接口仅支持 WebSocket 升级连接。', 426);
            const headerTicket = req.headers['x-pier-stream-ticket'];
            const queryTicket = (req.query as Record<string, unknown> | undefined)?.ticket;
            const ticket =
              typeof headerTicket === 'string'
                ? headerTicket
                : typeof queryTicket === 'string'
                  ? queryTicket
                  : '';
            const pending = hub.consumeDeviceStreamTicket(ticket, id);
            pendingDeviceStreamByReq.set(req, pending);
          },
        },
        (socket, req) => {
          const pending = pendingDeviceStreamByReq.get(req);
          if (!pending) {
            socket.close(4001, 'invalid stream ticket');
            return;
          }
          hub.attachDeviceStream(pending, socket);
        },
      );
    });
  }
  if (localBrowserApproval) localBrowserApprovalRoutes(app, journal, localBrowserApproval);
  app.get('/api/access/password/status', async () => ({
    enabled: !!(await journal.passwordVerifier()),
  }));
  app.post<{ Body: { password: string } }>(
    '/api/access/password/login',
    {
      bodyLimit: 8192,
      schema: { body: passwordSchema },
    },
    async (req) => {
      const originCheck = checkRequestOrigin(req, allowedOrigins);
      if (
        !req.headers.origin ||
        !originCheck.allowed ||
        (!originCheck.corsOrigin && req.headers['sec-fetch-site'] === 'cross-site')
      )
        throw new PierError('origin_denied', '请在工作区页面登录。', 403);
      await journal.takePasswordAttempt();
      const verifier = await journal.passwordVerifier();
      if (!verifier) throw new PierError('password_unavailable', '尚未设置访问密码。', 401);
      const [salt, encoded] = verifier.split(':');
      const actual = await passwordHash(req.body.password, salt);
      const expectedHash = Buffer.from(encoded, 'base64url');
      if (actual.length !== expectedHash.length || !timingSafeEqual(actual, expectedHash))
        throw new PierError('invalid_password', '密码不正确，请重新输入。', 401);
      const token = await journal.issuePasswordSession(verifier);
      if (!token) throw new PierError('password_changed', '密码已更改，请重新登录。', 401);
      return { token };
    },
  );
  app.post<{ Body: { invite: string } }>(
    '/api/access/redeem',
    {
      bodyLimit: 1024,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['invite'],
          properties: { invite: { type: 'string', pattern: accessLinkPattern } },
        },
      },
    },
    async (req) => {
      if (!req.headers.origin || !checkRequestOrigin(req, allowedOrigins).allowed) {
        throw new PierError('origin_denied', '请在工作区页面打开授权链接。', 403);
      }
      const token = await journal.redeemAccessLink(req.body.invite);
      return {
        token,
        ...(localBrowserApproval &&
          isLocalBrowser(req) && { grant: await journal.issueBrowserGrant() }),
      };
    },
  );
  app.get<{ Params: { shareId: string } }>(
    '/share/:shareId',
    { schema: { params: shareIdParams } },
    async (req, reply) =>
      reply
        .code(302)
        .header('Location', '/#share=' + req.params.shareId)
        .send(),
  );
  app.get<{ Params: { shareId: string } }>(
    '/api/shares/:shareId/status',
    { schema: { params: shareIdParams } },
    async (req) => {
      const share = await journal.getSessionShare(req.params.shareId);
      if (!share) throw new PierError('share_not_found', '该分享链接无效、已过期或已被撤销。', 404);
      return { available: true, mode: share.mode, expiresAt: share.expiresAt };
    },
  );
  app.post<{ Params: { shareId: string }; Body: { password: string } }>(
    '/api/shares/:shareId/login',
    {
      bodyLimit: 8192,
      schema: { params: shareIdParams, body: sharePasswordSchema },
    },
    async (req) => {
      const originCheck = checkRequestOrigin(req, allowedOrigins);
      if (
        !originCheck.allowed ||
        (!originCheck.corsOrigin && req.headers['sec-fetch-site'] === 'cross-site')
      )
        throw new PierError('origin_denied', '请在分享页面输入访问密码。', 403);
      await journal.takePasswordAttempt();
      const share = await journal.getSessionShare(req.params.shareId);
      if (!share) throw new PierError('share_not_found', '该分享链接无效、已过期或已被撤销。', 404);
      if (!(await verifyPasswordHash(req.body.password, share.verifier)))
        throw new PierError('invalid_password', '分享密码不正确，请重新输入。', 401);
      const issued = await journal.issueShareSession(share.id, share.verifier);
      if (!issued) throw new PierError('share_changed', '分享状态已变更，请重新输入密码。', 401);
      return issued;
    },
  );
  const shareGrants = new WeakMap<object, ShareGrant & { token: string }>();
  const principals = new WeakMap<object, HubPrincipal>();
  const assetScopedRequests = new WeakSet<object>();
  function archiveScopeForPrincipal(principal?: HubPrincipal): string {
    if (!principal) return 'admin';
    if (principal.role === 'admin' && principal.id === 'admin') return 'admin';
    return `${principal.role}:${principal.id}`;
  }
  async function detailForRequest(req: FastifyRequest, detail: Detail) {
    const grant = shareGrants.get(req);
    const annotated = await withRememberedPermission(
      detail.session.id,
      detail,
      grant ? undefined : archiveScopeForPrincipal(principals.get(req)),
    );
    return grant ? sanitizeSharedDetail(annotated, grant) : annotated;
  }
  function requireAdmin(req: object) {
    if (principals.get(req)?.role !== 'admin') {
      throw new PierError('forbidden', '此操作仅限工作区管理员执行。', 403);
    }
  }
  function isDelegatedReadOnlyOwnerFromMaps(
    principalId: string,
    sessionId: string,
    isolations: ReadonlyMap<string, SessionIsolationMetadata>,
    locks: ReadonlyMap<string, SessionPermissionLock>,
  ): boolean {
    const meta = isolations.get(sessionId);
    if (!meta || meta.delegatedOwnerId !== principalId) return false;
    const lock = locks.get(sessionId);
    return Boolean(lock && isReadOnlyPermissionMode(lock.maxPermissionMode));
  }

  async function isDelegatedReadOnlyOwner(
    principalId: string,
    sessionId: string,
  ): Promise<boolean> {
    const meta = await journal.sessionIsolation(sessionId);
    if (!meta || meta.delegatedOwnerId !== principalId) return false;
    const lock = await journal.sessionPermissionLock(sessionId);
    return Boolean(lock && isReadOnlyPermissionMode(lock.maxPermissionMode));
  }

  async function filterCatalogForPrincipal<T extends SessionList>(
    list: T,
    principal?: HubPrincipal,
    options: { includeHidden?: boolean; archivedIds?: ReadonlySet<string> } = {},
  ): Promise<T> {
    const includeHidden = options.includeHidden === true;
    const archivedIds =
      options.archivedIds ??
      (await journal.archivedSessionIds(archiveScopeForPrincipal(principal)));
    const annotatedSessions = archivedIds.size
      ? list.sessions.map((s) => (archivedIds.has(s.id) ? { ...s, archived: true } : s))
      : list.sessions;
    if (!principal || principal.role === 'admin') {
      const visibleSessions = includeHidden
        ? annotatedSessions
        : annotatedSessions.filter((s) => s.visibility !== 'hidden');
      return visibleSessions === list.sessions ? list : { ...list, sessions: visibleSessions };
    }
    const [isolations, locks, ownedDevices] = await Promise.all([
      journal.allSessionIsolations(),
      journal.allSessionPermissionLocks(),
      hub?.store.list(principal.id) ?? [],
    ]);
    const owned = new Set(ownedDevices.map((d) => d.id));
    return {
      ...list,
      sessions: annotatedSessions.filter((s) => {
        if (!includeHidden && s.visibility === 'hidden') return false;
        if (s.device && owned.has(s.device.id)) return true;
        return isDelegatedReadOnlyOwnerFromMaps(principal.id, s.id, isolations, locks);
      }),
      issues: list.issues.filter((issue) => !!issue.deviceId && owned.has(issue.deviceId)),
    };
  }
  async function checkPrincipalSession(
    principal: HubPrincipal,
    action: HubSessionAction,
    sessionId: string,
    request?: FastifyRequest,
  ): Promise<boolean> {
    if (principal.role === 'admin') return true;
    if (
      (action === 'read' || action === 'reply' || action === 'fork-readonly') &&
      (await isDelegatedReadOnlyOwner(principal.id, sessionId))
    ) {
      return true;
    }
    const { deviceId, ownerId } = await resolveSessionOwner(hub, sessionId);
    if (policy?.authorizeSession) {
      try {
        return (
          (await policy.authorizeSession(principal, action, {
            sessionId,
            deviceId,
            ownerId,
            ...(request && { request }),
          })) === true
        );
      } catch {
        return false;
      }
    }
    return Boolean(ownerId && ownerId === principal.id);
  }
  async function authorizePrincipalSession(
    principal: HubPrincipal,
    action: HubSessionAction,
    sessionId: string,
    request?: FastifyRequest,
  ) {
    if (await checkPrincipalSession(principal, action, sessionId, request)) return;
    if (action === 'mention') {
      throw new PierError('mention_access_denied', '无权提及或引用目标会话。', 403);
    }
    throw new PierError('session_access_denied', '无权访问此会话。', 403);
  }
  async function authorizePluginResource(
    pluginId: string,
    req: unknown,
    action: 'read' | 'write' | 'manage',
    resource: { type: string; id: string; ownerId?: string; scopeKey?: string },
  ): Promise<boolean> {
    if (!req || typeof req !== 'object') return false;
    const principal = principals.get(req);
    if (!principal) return false;
    if (principal.role === 'admin') return true;
    if (resource.ownerId !== undefined && resource.ownerId === principal.id) return true;
    if (!policy?.authorizeResource) return false;
    try {
      return (
        (await policy.authorizeResource(principal, action, {
          pluginId,
          resourceType: resource.type,
          resourceId: resource.id,
          ...(resource.ownerId !== undefined && { ownerId: resource.ownerId }),
          ...(resource.scopeKey !== undefined && { scopeKey: resource.scopeKey }),
          request: req as FastifyRequest,
        })) === true
      );
    } catch {
      return false;
    }
  }
  const pluginBindings: PluginHostBindings = {
    registerSessionCreationHook(pluginId, hook) {
      creationHooks.push({ pluginId, hook });
    },
    getTrustedCallerSession(request) {
      return trustedCallers.get(request as object);
    },
    readCreatedSessionId(pluginId, requestId) {
      return journal.sessionCredentials.readCreatedSessionId(pluginId, requestId);
    },
    async createSession(pluginId, input) {
      const localDeviceId = hub?.store.id ?? hostname();
      const isTargetRemote = Boolean(input.deviceId && input.deviceId !== localDeviceId);
      const trustedCaller = input.request ? trustedCallers.get(input.request as object) : undefined;
      const restricted = input.restrictedMcp || !!trustedCaller;
      if (restricted && isTargetRemote)
        throw new PierError('forbidden', '受限插件会话只能在本机创建。', 403);
      if (
        trustedCaller?.access === 'read' &&
        !isReadOnlyPermissionMode(input.settings?.permissionMode)
      ) {
        throw new PierError('forbidden', '只读会话凭据不允许创建可写会话。', 403);
      }
      if (input.request) {
        const caller = principals.get(input.request as object);
        if (caller?.role === 'user') {
          if (!input.deviceId) {
            throw new PierError('device_access_denied', '无权在汇总中心本机新建会话。', 403);
          }
          const target = await hub?.store.get(input.deviceId);
          if (!target) throw new PierError('device_not_found', '设备不存在。', 404);
          if (target.ownerId !== caller.id) {
            throw new PierError('device_access_denied', '无权在该设备新建会话。', 403);
          }
        }
      }
      const text = await applyCreatePromptContributors(
        input.text,
        input.pierMcp,
        input.pluginData,
        input.request,
      );
      const restrictedAccess: PierMcpAccess | undefined = restricted
        ? input.pierMcp === 'read' ||
          trustedCaller?.access === 'read' ||
          isReadOnlyPermissionMode(input.settings?.permissionMode)
          ? 'read'
          : 'read-write'
        : input.pierMcp;
      const creationPayload = {
        agent: input.agent,
        cwd: input.cwd,
        text,
        requestId: input.requestId,
        ...(restrictedAccess && { pierMcp: restrictedAccess }),
        ...(restricted && { restrictedPluginId: pluginId }),
        ...(input.settings && { settings: input.settings }),
      };
      const receipt = isTargetRemote
        ? await (async () => {
            if (!(service instanceof FederatedService)) {
              throw new PierError('device_not_found', '设备不存在。', 404);
            }
            return service.createRemoteSession(input.deviceId!, {
              ...creationPayload,
              pierMcp: input.pierMcp ?? 'read-write',
            });
          })()
        : await createNativeSession(
            service,
            journal,
            events,
            creationPayload,
            undefined,
            providerStore,
          );
      if (receipt.sessionId) {
        if (isTargetRemote && input.settings?.permissionMode) {
          await journal.rememberSessionPermissionMode(
            receipt.sessionId,
            input.settings.permissionMode,
          );
        }
        await notifySessionCreated({
          sessionId: receipt.sessionId,
          agent: input.agent,
          cwd: input.cwd,
          ...(isTargetRemote && input.deviceId && { deviceId: input.deviceId }),
          requestId: input.requestId,
          pierMcp: creationPayload.pierMcp,
          pluginData: input.pluginData,
        });
      }
      return receipt;
    },
    registerRoutes(pluginId, register, options) {
      extensionRouteRegistrations.push({
        pluginId,
        register,
        allowUserPrincipals: options?.allowUserPrincipals === true,
        authenticateRequest: options?.authenticateRequest,
        allowRequestAs: options?.allowRequestAs,
      });
    },
    registerWebSocket(pluginId, path, handler, options) {
      if (typeof handler !== 'function') {
        throw new Error(`Invalid WebSocket handler for plugin ${pluginId}`);
      }
      const { apiPath, fullUrl } = normalizePluginWsPath(pluginId, path);
      if (extensionWebSocketRegistrations.some((reg) => reg.fullUrl === fullUrl)) {
        throw new Error(`Duplicate plugin WebSocket route: ${fullUrl}`);
      }
      const ticketQueryParam = options?.ticketQueryParam?.trim() || 'ticket';
      if (forbiddenWsQueryTokenKeys.has(ticketQueryParam.toLowerCase())) {
        throw new Error(`Invalid ticketQueryParam name: ${ticketQueryParam}`);
      }
      const activeConnections = new Set<ActivePluginWsEntry>();
      const registration: ExtensionWebSocketRegistration = {
        pluginId,
        path: apiPath,
        fullUrl,
        handler,
        allowUserPrincipals: options?.allowUserPrincipals === true,
        requireTicket: options?.requireTicket !== false,
        ticketQueryParam,
        resourceAction: options?.resourceAction ?? 'read',
        allowOfflineDevice: options?.allowOfflineDevice === true,
        authorize: options?.authorize,
        activeConnections,
      };
      extensionWebSocketRegistrations.push(registration);
      return {
        revoke(filter, reason = 'connection revoked') {
          let closedCount = 0;
          for (const entry of [...activeConnections]) {
            const match =
              !filter ||
              filter({
                principal: entry.principal,
                deviceId: entry.getDeviceId(),
                metadata: entry.metadata,
              });
            if (match) {
              entry.revoke(4003, reason);
              closedCount++;
            }
          }
          return closedCount;
        },
        activeCount() {
          return activeConnections.size;
        },
      };
    },
    issueStreamTicket(pluginId, options) {
      return issuePluginStreamTicket(pluginId, options);
    },
    consumeStreamTicket(pluginId, ticket) {
      return consumePluginStreamTicket(pluginId, ticket);
    },
    async listDevices(options) {
      await localNodeRuntime.init();
      let principal: HubPrincipal | undefined;
      if (options?.request !== undefined) {
        if (shareGrants.has(options.request as object)) {
          throw new PierError('share_scope_denied', '外部分享凭证无权列举设备。', 403);
        }
        principal = principals.get(options.request as object);
        if (!principal) {
          throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
        }
      }
      const ownerScope = principal?.role === 'user' ? principal.id : options?.ownerId;
      const result: PierPluginDeviceInfo[] = [];
      if (principal?.role !== 'user' && !options?.ownerId) {
        result.push({
          id: localDeviceId,
          name: localDeviceName,
          role: 'hub',
          local: true,
          online: true,
          platform: `${process.platform}/${process.arch}`,
          nodeVersion: process.version,
          plugins: localNodeRuntime.descriptors(),
          capabilities: {
            chunkedRpc: true,
            pluginCall: true,
            deviceStream: true,
            historyWindows: true,
            lazyToolBodies: true,
            creationControls: true,
            artifacts: true,
          },
        });
      }
      if (hub) {
        for (const d of await hub.store.list(ownerScope)) {
          result.push({
            id: d.id,
            name: d.name,
            role: 'node',
            local: false,
            online: hub.online(d.id),
            ...(d.ownerId && { ownerId: d.ownerId }),
            ...(d.platform && { platform: d.platform }),
            ...(d.nodeVersion && { nodeVersion: d.nodeVersion }),
            ...(d.lastSeen && { lastSeen: d.lastSeen }),
            plugins: hub.devicePlugins(d.id),
            capabilities: hub.deviceCapabilities(d.id),
          });
        }
      }
      return result;
    },
    async getWorkspaceRole(): Promise<PluginWorkspaceRole> {
      const joined = await hub?.store.joined();
      if (!joined) return { role: 'hub' };
      return {
        role: 'node',
        hubId: joined.id,
        hubOrigin: joined.origin,
        connection: node?.status() ?? 'disconnected',
      };
    },
    async callDevicePlugin(callerPluginId, deviceId, pluginId, method, params, options) {
      if (typeof deviceId !== 'string' || !deviceId.trim()) {
        throw new PierError('invalid_request', 'deviceId 不能为空。', 400);
      }
      assertPluginCallScope(callerPluginId, pluginId);
      await assertPluginDeviceAccess(callerPluginId, options?.request, deviceId);
      if (deviceId === localDeviceId) {
        const timeoutMs =
          options?.timeoutMs === undefined
            ? 30_000
            : Math.max(100, Math.min(300_000, Math.trunc(options.timeoutMs)));
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        if (options?.signal) {
          if (options.signal.aborted) {
            throw new PierError('plugin_call_aborted', '插件调用已取消。', 499);
          }
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
        let timer: NodeJS.Timeout | undefined;
        try {
          return await new Promise((resolve, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new PierError('plugin_call_timeout', '本机插件调用超时。', 504));
            }, timeoutMs);
            timer.unref();
            localNodeRuntime
              .callMethod({
                pluginId,
                callerPluginId,
                method,
                params,
                signal: controller.signal,
              })
              .then((value) => resolve(value as never), reject);
          });
        } finally {
          if (timer) clearTimeout(timer);
          options?.signal?.removeEventListener('abort', onAbort);
        }
      }
      if (!hub) {
        throw new PierError('device_not_found', '设备不存在。', 404);
      }
      if (service instanceof FederatedService) {
        return service.callRemoteDevicePlugin(deviceId, {
          pluginId,
          callerPluginId,
          method,
          params,
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        });
      }
      return hub.callPlugin(deviceId, {
        pluginId,
        callerPluginId,
        method,
        params,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      });
    },
    async openDeviceStream(callerPluginId, deviceId, options) {
      if (typeof deviceId !== 'string' || !deviceId.trim()) {
        throw new PierError('invalid_request', 'deviceId 不能为空。', 400);
      }
      const targetPluginId = options.pluginId ?? callerPluginId;
      assertPluginCallScope(callerPluginId, targetPluginId);
      await assertPluginDeviceAccess(callerPluginId, options.request, deviceId);
      if (deviceId === localDeviceId) {
        return localNodeRuntime.openLocalStream({
          pluginId: targetPluginId,
          callerPluginId,
          streamType: options.streamType,
          params: options.params,
          maxBufferedBytes: options.maxBufferedBytes,
          idleTimeoutMs: options.idleTimeoutMs,
        });
      }
      if (!hub) {
        throw new PierError('device_not_found', '设备不存在。', 404);
      }
      if (service instanceof FederatedService) {
        return service.openRemoteDeviceStream(deviceId, {
          pluginId: targetPluginId,
          callerPluginId,
          streamType: options.streamType,
          params: options.params,
          maxBufferedBytes: options.maxBufferedBytes,
          idleTimeoutMs: options.idleTimeoutMs,
          connectTimeoutMs: options.connectTimeoutMs,
          signal: options.signal,
        });
      }
      return hub.openDeviceStream(deviceId, {
        pluginId: targetPluginId,
        callerPluginId,
        streamType: options.streamType,
        params: options.params,
        maxBufferedBytes: options.maxBufferedBytes,
        idleTimeoutMs: options.idleTimeoutMs,
        connectTimeoutMs: options.connectTimeoutMs,
        signal: options.signal,
      });
    },
    getRequestPrincipal(request) {
      if (!request || typeof request !== 'object') return undefined;
      return principals.get(request);
    },
    authorizeResource(pluginId, request, action, resource) {
      return authorizePluginResource(pluginId, request, action, resource);
    },
    async authorizeSession(request, action, sessionId) {
      if (!request || typeof request !== 'object') return false;
      const principal = principals.get(request);
      if (!principal) return false;
      if (principal.role === 'admin') return true;
      try {
        await authorizePrincipalSession(principal, action, sessionId, request as FastifyRequest);
        return true;
      } catch {
        return false;
      }
    },
    async listSessionsForRequest(request) {
      if (!request || typeof request !== 'object') return { sessions: [], issues: [] };
      const principal = principals.get(request);
      if (!principal) return { sessions: [], issues: [] };
      const list = await directory.read();
      return filterCatalogForPrincipal(list, principal);
    },
    registerAttentionProvider(pluginId, provider) {
      attentionProviders.push({ pluginId, provider });
    },
    emitPluginEvent(pluginId, event) {
      void events.publishPluginEvent(pluginId, event).catch((err) => {
        app.log.warn(
          { pluginId, error: err instanceof Error ? err.message : String(err) },
          'pier.plugin.event_publish_failed',
        );
      });
    },
    beginPluginRegistration(pluginId) {
      const hookCount = creationHooks.length;
      const createCount = createPromptContributors.length;
      const sendCount = sendPromptContributors.length;
      return () => {
        creationHooks.length = hookCount;
        createPromptContributors.length = Math.min(createPromptContributors.length, createCount);
        sendPromptContributors.length = Math.min(sendPromptContributors.length, sendCount);
        for (let i = extensionRouteRegistrations.length - 1; i >= 0; i--) {
          if (extensionRouteRegistrations[i].pluginId === pluginId) {
            extensionRouteRegistrations.splice(i, 1);
          }
        }
        for (let i = extensionWebSocketRegistrations.length - 1; i >= 0; i--) {
          if (extensionWebSocketRegistrations[i].pluginId === pluginId) {
            extensionWebSocketRegistrations.splice(i, 1);
          }
        }
        for (let i = attentionProviders.length - 1; i >= 0; i--) {
          if (attentionProviders[i].pluginId === pluginId) {
            attentionProviders.splice(i, 1);
          }
        }
      };
    },
    forwardInternalAuth(req) {
      if (trustedCallers.has(req)) {
        return {
          headers: {
            [sessionCredentialHeader]: req.headers[sessionCredentialHeader] as string,
            'x-pier-internal-secret': internalAgentSecret,
            'x-pier-agent-tool': '1',
          },
        };
      }
      const principal = principals.get(req);
      const baseHeaders: Record<string, string> = {
        'x-pier-internal-secret': internalAgentSecret,
        'x-pier-agent-tool': '1',
      };
      if (
        !principal ||
        (principal.role === 'admin' && principal.id === 'admin' && principal.metadata === undefined)
      ) {
        return { headers: baseHeaders };
      }
      const nonce = randomBytes(16).toString('base64url');
      internalPrincipals.set(nonce, principal);
      return {
        headers: {
          ...baseHeaders,
          'x-pier-internal-principal': nonce,
        },
        cleanup: () => {
          internalPrincipals.delete(nonce);
        },
      };
    },
  };
  async function verifyShareableSession(id: string) {
    const remote = parseRemote(id);
    if (remote && service instanceof FederatedService) {
      const known =
        (await service.hub.store.get(remote.device))?.sessions.some(
          (s) => s.id === remote.session,
        ) === true;
      if (known) return;
      const list = await directory.read();
      if (list.sessions.some((s) => s.id === id)) return;
      throw new PierError('session_not_found', '会话不存在。', 404);
    }
    await service.authorize(id);
  }
  async function resolveSessionForRename(id: string): Promise<{
    getOriginalTitle(): Promise<string>;
  }> {
    const remote = parseRemote(id);
    if (remote && service instanceof FederatedService) {
      const found = (await service.hub.store.get(remote.device))?.sessions.find(
        (s) => s.id === remote.session,
      );
      if (!found) throw new PierError('session_not_found', '会话不存在。', 404);
      return { getOriginalTitle: async () => found.title };
    }
    const authorized = await service.authorize(id);
    return {
      getOriginalTitle: async () => {
        if ('title' in authorized.session && typeof authorized.session.title === 'string') {
          return authorized.session.title;
        }
        return (await authorized.adapter.lookup(authorized.nativeId)).title;
      },
    };
  }
  app.register(
    async (api) => {
      async function authenticatePluginWebSocketRequest(
        req: FastifyRequest,
        wsReg: ExtensionWebSocketRegistration,
      ) {
        const originCheck = checkRequestOrigin(req, allowedOrigins);
        if (
          !originCheck.allowed ||
          (!originCheck.corsOrigin && req.headers['sec-fetch-site'] === 'cross-site')
        ) {
          throw new PierError('origin_denied', 'WebSocket 请求来源未在允许列表中。', 403);
        }
        const queryObj = (req.query ?? {}) as Record<string, unknown>;
        for (const key of Object.keys(queryObj)) {
          if (forbiddenWsQueryTokenKeys.has(key.toLowerCase())) {
            throw new PierError(
              'query_token_forbidden',
              'WebSocket URL 查询参数禁止传递长期访问凭证，请改用一次性短时 ticket。',
              401,
            );
          }
        }
        const header = req.headers.authorization ?? '';
        const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
        if (bearer && (await journal.resolveShareSession(bearer))) {
          throw new PierError('share_scope_denied', '外部分享凭证无权访问插件 WebSocket。', 403);
        }
        if (!req.ws) {
          throw new PierError('upgrade_required', '此接口仅支持 WebSocket 升级连接。', 426);
        }
        const rawTicket = queryObj[wsReg.ticketQueryParam];
        let consumed: ConsumedPluginStreamTicket | undefined;
        if (rawTicket !== undefined) {
          if (typeof rawTicket !== 'string') {
            throw new PierError('invalid_stream_ticket', '一次性连接凭证格式无效。', 401);
          }
          consumed = consumePluginStreamTicket(wsReg.pluginId, rawTicket);
          if (!consumed) {
            throw new PierError(
              'invalid_stream_ticket',
              '一次性连接凭证无效、已过期或已使用。',
              401,
            );
          }
          principals.set(req, consumed.principal);
          wsConsumedTickets.set(req, consumed);
        } else if (wsReg.requireTicket) {
          throw new PierError('missing_stream_ticket', '缺少一次性 WebSocket 连接凭证。', 401);
        } else {
          const authorization = Buffer.from(header);
          const validMaster =
            authorization.length === expected.length && timingSafeEqual(authorization, expected);
          const validService = !validMaster && matchesServiceToken(header, serviceTokens);
          if (
            validMaster ||
            validService ||
            (bearer && (await journal.hasPasswordSession(bearer)))
          ) {
            principals.set(req, { id: 'admin', role: 'admin' });
          } else {
            const resolved = policy?.resolvePrincipal
              ? await policy.resolvePrincipal(req)
              : undefined;
            if (!resolved) {
              throw new PierError('unauthorized', 'WebSocket 连接未通过身份认证。', 401);
            }
            principals.set(req, resolved);
          }
        }
        const principal = principals.get(req);
        if (!principal) {
          throw new PierError('unauthorized', 'WebSocket 连接未通过身份认证。', 401);
        }
        if (principal.role !== 'admin' && !wsReg.allowUserPrincipals) {
          throw new PierError('forbidden', '此插件 WebSocket 仅限工作区管理员访问。', 403);
        }
        if (consumed?.resource && principal.role === 'user') {
          const allowed = await authorizePluginResource(
            wsReg.pluginId,
            req,
            wsReg.resourceAction,
            consumed.resource,
          );
          if (!allowed) {
            throw new PierError('forbidden', '无权访问目标插件资源。', 403);
          }
        }
        if (consumed?.deviceId) {
          await assertPluginDeviceAccess(wsReg.pluginId, req, consumed.deviceId);
          if (
            !wsReg.allowOfflineDevice &&
            consumed.deviceId !== localDeviceId &&
            !hub?.online(consumed.deviceId)
          ) {
            throw new PierError('device_offline', '目标设备未在线。', 503);
          }
        }
        if (wsReg.authorize) {
          let allowed = false;
          try {
            allowed =
              (await wsReg.authorize({
                request: req,
                principal,
                ...(consumed && { ticket: consumed }),
                authorizeResource: (action, resource) =>
                  authorizePluginResource(wsReg.pluginId, req, action, resource),
              })) === true;
          } catch {
            allowed = false;
          }
          if (!allowed) {
            throw new PierError('forbidden', 'WebSocket 访问未获授权。', 403);
          }
        }
      }
      api.addHook('onRequest', async (req) => {
        if (!checkRequestOrigin(req, allowedOrigins).allowed) {
          throw new PierError('origin_denied', '请求来源与本地服务不一致', 403);
        }
        if (trustedCallers.has(req)) return;
        const wsReg = req.routeOptions.url ? pluginWsRoutes.get(req.routeOptions.url) : undefined;
        if (wsReg) {
          await authenticatePluginWebSocketRequest(req, wsReg);
          return;
        }
        const header = req.headers.authorization ?? '';
        const authorization = Buffer.from(header);
        const validMaster =
          authorization.length === expected.length && timingSafeEqual(authorization, expected);
        const validService = !validMaster && matchesServiceToken(header, serviceTokens);
        const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
        const assetScope = !header ? authorizedAsset(req, journal.token) : undefined;
        if (validMaster) {
          const internalSecret = req.headers['x-pier-internal-secret'];
          const internalNonce = req.headers['x-pier-internal-principal'];
          if (typeof internalSecret === 'string' && typeof internalNonce === 'string') {
            const secretBuf = Buffer.from(internalSecret);
            const scoped =
              secretBuf.length === internalAgentSecretBuf.length &&
              timingSafeEqual(secretBuf, internalAgentSecretBuf)
                ? internalPrincipals.get(internalNonce)
                : undefined;
            if (!scoped) {
              throw new PierError('unauthorized', '内部调用上下文无效。', 401);
            }
            if (isInternalRequestAsOrigin(req.headers)) {
              const routeTemplate = req.routeOptions.url
                ? `${req.method.toUpperCase()}:${req.routeOptions.url}`
                : '';
              if (!allowedRequestAsRouteTemplates.has(routeTemplate)) {
                throw new PierError('forbidden', '此接口不在插件后台调用白名单内。', 403);
              }
            }
            principals.set(req, scoped);
          } else {
            principals.set(req, { id: 'admin', role: 'admin' });
          }
        } else if (
          assetScope === 'admin' ||
          validService ||
          (bearer && (await journal.hasPasswordSession(bearer)))
        ) {
          if (assetScope === 'admin') assetScopedRequests.add(req);
          principals.set(req, { id: 'admin', role: 'admin' });
        } else if (assetScope === 'user') {
          assetScopedRequests.add(req);
          principals.set(req, { id: 'plugin-assets', role: 'user' });
        } else {
          const grant = bearer ? await journal.resolveShareSession(bearer) : undefined;
          if (grant) {
            shareGrants.set(req, { ...grant, token: bearer });
            assertShareScope(
              grant,
              req.method,
              req.routeOptions.url,
              req.params as Record<string, unknown> | undefined,
              req.query as Record<string, unknown> | undefined,
            );
            return;
          }
          const resolved = policy?.resolvePrincipal
            ? await policy.resolvePrincipal(req)
            : undefined;
          if (!resolved) {
            const routeKey = req.routeOptions.url
              ? `${req.method.toUpperCase()}:${req.routeOptions.url}`
              : '';
            const pluginAuth = routeKey ? pluginRouteAuthenticators.get(routeKey) : undefined;
            if (pluginAuth) {
              let ok = false;
              try {
                ok = (await pluginAuth.authenticate(req)) === true;
              } catch {
                ok = false;
              }
              if (ok) {
                pluginAuthenticated.set(req, pluginAuth.pluginId);
                return;
              }
            }
            throw new PierError(
              'unauthorized',
              '请在运行服务的机器上用 Pier 的 open 命令获取授权链接',
              401,
            );
          }
          principals.set(req, resolved);
        }
        const principal = principals.get(req);
        if (principal?.role === 'user') {
          const check = sessionActionForRoute(
            req.method,
            req.routeOptions.url,
            req.params as Record<string, unknown> | undefined,
            req.query as Record<string, unknown> | undefined,
          );
          if (check) {
            await authorizePrincipalSession(principal, check.action, check.sessionId, req);
          }
        }
      });
      if (pluginManagement)
        pluginManagementRoutes(api, requireAdmin, pluginManagement, collectPluginFailures);
      const isRemoteDevice = (deviceId?: string) =>
        !!deviceId && deviceId !== (hub?.store.id ?? hostname());
      const assertDeviceOwner = async (req: object, deviceId: string) => {
        const principal = principals.get(req);
        if (principal?.role === 'user') {
          const target = await hub?.store.get(deviceId);
          if (!target) throw new PierError('device_not_found', '设备不存在。', 404);
          if (target.ownerId !== principal.id)
            throw new PierError('device_access_denied', '无权访问该设备。', 403);
        }
      };
      api.get<{ Querystring: { deviceId?: string } }>(
        '/runtimes',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                deviceId: { type: 'string', minLength: 1, maxLength: 128 },
              },
            },
          },
        },
        async (req) => {
          if (isRemoteDevice(req.query.deviceId)) {
            await assertDeviceOwner(req, req.query.deviceId!);
            if (!(service instanceof FederatedService))
              throw new PierError('device_not_found', '设备不存在。', 404);
            return service.remoteRuntimes(req.query.deviceId!);
          }
          return service.runtimeSources();
        },
      );
      api.get<{ Querystring: { path?: string } }>(
        '/directories',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', maxLength: 1024 },
              },
            },
          },
        },
        async (req) => {
          requireAdmin(req);
          return listLocalDirectories(req.query.path);
        },
      );
      api.get<{ Querystring: { sessionIds?: string } }>(
        '/attention',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionIds: { type: 'string', maxLength: 8192 },
              },
            },
          },
        },
        async (req): Promise<AttentionSnapshot> => {
          const principal = principals.get(req);
          const scope = principal?.id ?? 'admin';
          const [dismissals, archivedIds] = await Promise.all([
            journal.attentionDismissals(scope),
            journal.archivedSessionIds(archiveScopeForPrincipal(principal)),
          ]);
          const requestedIds =
            req.query.sessionIds !== undefined
              ? req.query.sessionIds
                  .split(',')
                  .map((item) => item.trim())
                  .filter(Boolean)
                  .slice(0, 500)
              : undefined;
          const rawCatalog = await directory.read();
          const visible = await filterCatalogForPrincipal(rawCatalog, principal, { archivedIds });
          let visibleSessions = visible.sessions;
          if (principal?.role === 'user' && requestedIds?.length && policy?.authorizeSession) {
            const visibleSet = new Set(visibleSessions.map((s) => s.id));
            const byId = new Map(rawCatalog.sessions.map((s) => [s.id, s]));
            const extras = [];
            for (const id of requestedIds) {
              if (visibleSet.has(id)) continue;
              const candidate = byId.get(id);
              if (!candidate) continue;
              try {
                await authorizePrincipalSession(principal, 'read', id, req);
                extras.push(archivedIds.has(id) ? { ...candidate, archived: true } : candidate);
              } catch {
                /* Unauthorized session remains invisible. */
              }
            }
            if (extras.length) visibleSessions = [...visibleSessions, ...extras];
          }
          const coreItems = computeSessionAttention(visibleSessions, {
            dismissals,
            sessionIds: requestedIds,
          });
          const requestedSet = requestedIds !== undefined ? new Set(requestedIds) : undefined;
          const pluginItems: AttentionItem[] = [];
          for (const { pluginId, provider } of attentionProviders) {
            try {
              const supplied = await provider({
                principal,
                request: req,
                ...(requestedIds !== undefined && { sessionIds: requestedIds }),
              });
              for (const item of supplied ?? []) {
                if (requestedSet) {
                  if (!item.sessionId || !requestedSet.has(item.sessionId)) continue;
                }
                pluginItems.push({
                  ...item,
                  source: item.source || pluginId,
                });
              }
            } catch (err) {
              req.log.warn(
                {
                  plugin: pluginId,
                  code: err instanceof PierError ? err.code : 'attention_provider_failed',
                },
                'pier.plugin.attention_failed',
              );
            }
          }
          const items = sortAttentionItems([...coreItems, ...pluginItems]);
          return {
            generatedAt: new Date().toISOString(),
            total: items.length,
            items,
            dismissals,
          };
        },
      );
      api.get('/attention/dismissals', async (req) => {
        const scope = principals.get(req)?.id ?? 'admin';
        return { dismissals: await journal.attentionDismissals(scope) };
      });
      api.post<{ Body: { items: Array<{ sessionId: string; updatedAt: string }> } }>(
        '/attention/dismiss',
        {
          bodyLimit: 64 * 1024,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['items'],
              properties: {
                items: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 500,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['sessionId', 'updatedAt'],
                    properties: {
                      sessionId: { type: 'string', minLength: 1, maxLength: 512 },
                      updatedAt: { type: 'string', minLength: 1, maxLength: 64 },
                    },
                  },
                },
              },
            },
          },
        },
        async (req) => {
          const scope = principals.get(req)?.id ?? 'admin';
          const dismissals = await journal.dismissAttention(req.body.items, scope);
          publishBusMessage({
            type: 'attention.changed',
            scope,
            sessionIds: req.body.items.map((item) => item.sessionId),
          });
          return { dismissals };
        },
      );
      api.post<{ Body: { sessionIds?: string[] } }>(
        '/attention/restore',
        {
          bodyLimit: 32 * 1024,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionIds: {
                  type: 'array',
                  maxItems: 500,
                  items: { type: 'string', minLength: 1, maxLength: 512 },
                },
              },
            },
          },
        },
        async (req) => {
          const scope = principals.get(req)?.id ?? 'admin';
          const dismissals = await journal.restoreAttention(req.body.sessionIds, scope);
          publishBusMessage({
            type: 'attention.changed',
            scope,
            ...(req.body.sessionIds && { sessionIds: req.body.sessionIds }),
          });
          return { dismissals };
        },
      );
      api.get<{ Querystring: { agent?: Agent; wireApi?: ProviderWireApi; deviceId?: string } }>(
        '/providers',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                agent: { type: 'string', pattern: agentIdPattern.source },
                wireApi: { enum: [...providerWireApis] },
                deviceId: { type: 'string', minLength: 1, maxLength: 128 },
              },
            },
          },
        },
        async (req) => {
          if (isRemoteDevice(req.query.deviceId)) {
            await assertDeviceOwner(req, req.query.deviceId!);
            if (!(service instanceof FederatedService))
              throw new PierError('device_not_found', '设备不存在。', 404);
            return service.remoteProviders(req.query.deviceId!, req.query.wireApi);
          }
          return providerStore.list({
            ...(req.query.agent && { agent: req.query.agent }),
            ...(req.query.wireApi && { wireApis: [req.query.wireApi] }),
          });
        },
      );
      api.get<{ Querystring: { deviceId?: string } }>(
        '/providers/defaults',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                deviceId: { type: 'string', minLength: 1, maxLength: 128 },
              },
            },
          },
        },
        async (req) => {
          if (isRemoteDevice(req.query.deviceId)) {
            await assertDeviceOwner(req, req.query.deviceId!);
            if (!(service instanceof FederatedService))
              throw new PierError('device_not_found', '设备不存在。', 404);
            return { defaults: await service.remoteProviderDefaults(req.query.deviceId!) };
          }
          return { defaults: providerStore.getDefaults() };
        },
      );
      api.put<{
        Params: { wireApi: ProviderWireApi };
        Querystring: { deviceId?: string };
        Body: { providerId: string | null };
      }>(
        '/providers/defaults/:wireApi',
        {
          bodyLimit: 4 * 1024,
          schema: {
            params: providerWireApiParams,
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                deviceId: { type: 'string', minLength: 1, maxLength: 128 },
              },
            },
            body: setProviderDefaultSchema,
          },
        },
        async (req) => {
          requireAdmin(req);
          if (isRemoteDevice(req.query.deviceId)) {
            await assertDeviceOwner(req, req.query.deviceId!);
            if (!(service instanceof FederatedService))
              throw new PierError('device_not_found', '设备不存在。', 404);
            return {
              defaults: await service.remoteSetProviderDefault(
                req.query.deviceId!,
                req.params.wireApi,
                req.body.providerId,
              ),
            };
          }
          return {
            defaults: providerStore.setDefaultForWireApi(req.params.wireApi, req.body.providerId),
          };
        },
      );
      api.post<{ Body: ProbeProviderDraftInput }>(
        '/providers/probe',
        {
          bodyLimit: 32 * 1024,
          schema: { body: probeProviderDraftSchema },
        },
        async (req) => {
          requireAdmin(req);
          return providerStore.probeDraft(req.body);
        },
      );
      api.get<{
        Params: { providerId: string };
        Querystring: { refresh?: string; deviceId?: string };
      }>(
        '/providers/:providerId/models',
        {
          schema: {
            params: providerIdParams,
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                refresh: { enum: ['1', 'true'] },
                deviceId: { type: 'string', minLength: 1, maxLength: 128 },
              },
            },
          },
        },
        async (req) => {
          const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
          if (isRemoteDevice(req.query.deviceId)) {
            await assertDeviceOwner(req, req.query.deviceId!);
            if (!(service instanceof FederatedService))
              throw new PierError('device_not_found', '设备不存在。', 404);
            return service.remoteProviderModels(
              req.query.deviceId!,
              req.params.providerId,
              refresh,
            );
          }
          return providerStore.replyModels(req.params.providerId, { refresh });
        },
      );
      api.put<{ Params: { providerId: string }; Body: Omit<UpsertProviderInput, 'id'> }>(
        '/providers/:providerId',
        {
          bodyLimit: 32 * 1024,
          schema: { params: providerIdParams, body: upsertProviderSchema },
        },
        async (req) => {
          requireAdmin(req);
          return providerStore.upsert({ ...req.body, id: req.params.providerId });
        },
      );
      api.delete<{ Params: { providerId: string } }>(
        '/providers/:providerId',
        { schema: { params: providerIdParams } },
        async (req) => {
          requireAdmin(req);
          if (!providerStore.remove(req.params.providerId))
            throw new PierError('provider_not_found', '模型通道不存在。', 404);
          return { ok: true };
        },
      );
      api.post<{ Params: { providerId: string } }>(
        '/providers/:providerId/probe',
        { schema: { params: providerIdParams } },
        async (req) => {
          requireAdmin(req);
          return providerStore.probe(req.params.providerId);
        },
      );
      api.get('/access/password/generated', async (req, reply) => {
        requireAdmin(req);
        reply.header('Cache-Control', 'no-store');
        return { password: (await journal.generatedPassword()) ?? null };
      });
      await api.register(fastifySSE.default);
      if (hub) {
        api.get('/devices', async (req) => {
          const principal = principals.get(req);
          const ownerScope = principal?.role === 'user' ? principal.id : undefined;
          const joined = await hub.store.joined();
          const suggestedOrigin =
            !joined && suggestOrigin ? await suggestOrigin().catch(() => undefined) : undefined;
          return {
            id: hub.store.id,
            name: hub.store.name,
            role: joined ? 'node' : 'hub',
            ...(suggestedOrigin && { suggestedOrigin }),
            ...(joined && {
              hub: {
                id: joined.id,
                origin: joined.origin,
                connection: node?.status() ?? 'disconnected',
              },
            }),
            devices: (await hub.store.list(ownerScope)).map((d) => {
              const online = hub.online(d.id);
              const devicePlugins = online ? hub.devicePlugins(d.id) : [];
              return {
                id: d.id,
                name: d.name,
                ...(d.ownerId && { ownerId: d.ownerId }),
                ...(d.platform && { platform: d.platform }),
                ...(d.nodeVersion && { nodeVersion: d.nodeVersion }),
                lastSeen: d.lastSeen,
                online,
                ...(devicePlugins.length > 0 && { plugins: devicePlugins }),
              };
            }),
          };
        });
        api.post<{ Body: { origin: string } }>(
          '/devices/invitation',
          {
            schema: {
              body: {
                type: 'object',
                additionalProperties: false,
                required: ['origin'],
                properties: { origin: { type: 'string', minLength: 1, maxLength: 2048 } },
              },
            },
          },
          async (req) => {
            const principal = principals.get(req);
            const ownerId = principal?.role === 'user' ? principal.id : undefined;
            const normalizedOrigin = hubOrigin(req.body.origin);
            return {
              link: invitationLink(
                normalizedOrigin,
                hub.store.id,
                await hub.store.issueInvitation(ownerId),
                normalizedOrigin.startsWith('https:') ? hub.publicPin : undefined,
              ),
              expiresIn: 600,
            };
          },
        );
        api.post<{ Body: { origin?: string } }>(
          '/devices/pair-code',
          {
            schema: {
              body: {
                type: 'object',
                additionalProperties: false,
                properties: { origin: { type: 'string', minLength: 1, maxLength: 2048 } },
              },
            },
          },
          async (req): Promise<DevicePairCodeResult> => {
            const principal = principals.get(req);
            const ownerId = principal?.role === 'user' ? principal.id : undefined;
            const code = await hub.store.issueInvitation(ownerId);
            const normalizedOrigin = req.body?.origin ? hubOrigin(req.body.origin) : undefined;
            const pinFlag =
              normalizedOrigin?.startsWith('https:') && hub.publicPin
                ? ` --pin ${hub.publicPin}`
                : '';
            return {
              code,
              hubId: hub.store.id,
              expiresIn: 600,
              ...(normalizedOrigin && {
                command: `pier connect --hub ${normalizedOrigin} --pair ${code}${pinFlag}`,
              }),
            };
          },
        );
        if (node)
          api.post<{ Body: { invitation: string } }>(
            '/devices/join',
            {
              bodyLimit: 4096,
              schema: {
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['invitation'],
                  properties: { invitation: { type: 'string', minLength: 1, maxLength: 3000 } },
                },
              },
            },
            async (req) => {
              requireAdmin(req);
              const joined = await joinHub(hub.store, req.body.invitation);
              await syncWorkspaceInfo(true);
              await node.start();
              return joined;
            },
          );
        if (node)
          api.post<{ Body: DevicePairRedeemInput }>(
            '/devices/pair-with-code',
            {
              bodyLimit: 4096,
              schema: { body: nodePairCodeRedeemSchema },
            },
            async (req) => {
              requireAdmin(req);
              const paired = await pairWithCode(hub.store, req.body);
              await syncWorkspaceInfo(true);
              await node.reconnect();
              return paired;
            },
          );
        if (node)
          api.post<{ Body: DeviceEnrollInput }>(
            '/devices/enroll',
            {
              bodyLimit: 8192,
              schema: { body: nodeEnrollBodySchema },
            },
            async (req) => {
              requireAdmin(req);
              const enrolled = await enrollWithHub(hub.store, req.body);
              await syncWorkspaceInfo(true);
              await node.reconnect();
              return enrolled;
            },
          );
        if (node)
          api.post('/devices/leave', async (req) => {
            requireAdmin(req);
            const force =
              typeof req.body === 'object' &&
              req.body !== null &&
              (req.body as { force?: unknown }).force === true;
            await node.leaveRevoked(force);
            await syncWorkspaceInfo(true);
            return { ok: true };
          });
        api.delete<{ Querystring: { maxAgeDays?: string } }>(
          '/devices/offline',
          {
            schema: {
              querystring: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  maxAgeDays: { type: 'string', pattern: '^(?:0|[1-9][0-9]{0,2})$' },
                },
              },
            },
          },
          async (req) => {
            requireAdmin(req);
            const days = req.query.maxAgeDays ? Math.min(365, Number(req.query.maxAgeDays)) : 7;
            const removed = await hub.store.pruneOffline(days * 86_400_000, (id) => hub.online(id));
            for (const item of removed) await events.removeDevice(item.id, item.sessions);
            return { removed: removed.map((item) => item.id) };
          },
        );
        api.patch<{ Params: { id: string }; Body: { name: string } }>(
          '/devices/:id',
          {
            schema: {
              params: {
                type: 'object',
                required: ['id'],
                properties: { id: { type: 'string', format: 'uuid' } },
              },
              body: {
                type: 'object',
                additionalProperties: false,
                required: ['name'],
                properties: { name: { type: 'string', minLength: 1, maxLength: 128 } },
              },
            },
          },
          async (req) => {
            const { id } = req.params;
            const previous = await hub.store.get(id);
            const principal = principals.get(req);
            if (principal?.role === 'user') {
              if (!previous) throw new PierError('device_not_found', '设备不存在。', 404);
              if (previous.ownerId !== principal.id)
                throw new PierError('device_access_denied', '无权操作该设备。', 403);
            }
            const name = await hub.store.rename(id, req.body.name);
            if (previous && previous.name !== name)
              await events.deviceCatalog(id, previous.sessions, previous.sessions, { force: true });
            return { id, name };
          },
        );
        api.delete<{ Params: { id: string } }>(
          '/devices/:id',
          {
            schema: {
              params: {
                type: 'object',
                required: ['id'],
                properties: { id: { type: 'string', format: 'uuid' } },
              },
            },
          },
          async (req) => {
            const existing = await hub.store.get(req.params.id);
            const principal = principals.get(req);
            if (principal?.role === 'user') {
              if (!existing) throw new PierError('device_not_found', '设备不存在。', 404);
              if (existing.ownerId !== principal.id)
                throw new PierError('device_access_denied', '无权操作该设备。', 403);
            }
            const sessions = existing?.sessions ?? [];
            if (!(await hub.revoke(req.params.id)))
              throw new PierError('device_not_found', '设备不存在。', 404);
            await events.removeDevice(req.params.id, sessions);
            return { ok: true };
          },
        );
      }
      eventRoutes(
        api,
        events,
        service,
        shutdown.signal,
        async (req) => {
          const grant = shareGrants.get(req);
          return !grant || !!(await journal.resolveShareSession(grant.token));
        },
        async (req, sessionId) => {
          const principal = principals.get(req);
          if (!principal || principal.role === 'admin') return true;
          const querySession = (req.query as { session?: string } | undefined)?.session;
          if (typeof querySession === 'string') return sessionId === querySession;
          return (
            (await resolveSessionOwner(hub, sessionId)).ownerId === principal.id ||
            (await isDelegatedReadOnlyOwner(principal.id, sessionId))
          );
        },
        async (req, event) => {
          if (shareGrants.has(req)) return false;
          const principal = principals.get(req);
          if (!principal) return false;
          const querySession = (req.query as { session?: string } | undefined)?.session;
          if (typeof querySession === 'string' && event.sessionId !== querySession) return false;
          if (principal.role === 'admin') return true;
          if (event.ownerId) return event.ownerId === principal.id;
          if (event.sessionId)
            return (
              (await resolveSessionOwner(hub, event.sessionId)).ownerId === principal.id ||
              (await isDelegatedReadOnlyOwner(principal.id, event.sessionId))
            );
          return false;
        },
        eventBus,
      );
      sessionImageRoutes(api, service);
      api.get<{ Params: { id: string; key: string } }>(
        '/sessions/:id/visualizations/:key',
        {
          schema: {
            params: {
              type: 'object',
              required: ['id', 'key'],
              properties: {
                id: { type: 'string', maxLength: 200 },
                key: { type: 'string', pattern: '^[0-9a-f]{64}$' },
              },
            },
          },
        },
        async (req) => ({ html: await service.readHtml(req.params.id, req.params.key) }),
      );
      api.get<{ Params: { id: string }; Querystring: { path: string } }>(
        '/sessions/:id/artifact',
        {
          schema: {
            params,
            querystring: {
              type: 'object',
              additionalProperties: false,
              required: ['path'],
              properties: {
                path: { type: 'string', minLength: 1, maxLength: 4096 },
              },
            },
          },
        },
        async (req, reply) => {
          if (shareGrants.has(req)) {
            throw new PierError(
              'share_scope_denied',
              '外部单会话分享默认禁止预览宿主机 file:// 产物。',
              403,
            );
          }
          const artifact = await service.readArtifact(req.params.id, req.query.path);
          reply
            .type('application/json; charset=utf-8')
            .header('X-Content-Type-Options', 'nosniff')
            .header('Cache-Control', 'no-store');
          return artifact;
        },
      );
      const creationFields = (sources: ReturnType<PierService['pierCreationSources']>) => ({
        ...(sources.length > 0 && {
          creationAgents: sources.map(({ agent }) => agent),
          creationAgentLabels: Object.fromEntries(
            sources.flatMap(({ agent, label }) => (label ? [[agent, label]] : [])),
          ),
        }),
      });
      agentReadRoutes(
        api,
        service,
        events,
        directory,
        {
          id: hub?.store.id ?? hostname(),
          name: hub?.store.name ?? hostname(),
          role: 'center',
          online: true,
          ...creationFields(service.pierCreationSources()),
        },
        async () =>
          hub
            ? (await hub.store.list()).map((d) => ({
                id: d.id,
                name: d.name,
                role: 'node' as const,
                online: hub.online(d.id),
                ...creationFields(hub.pierCreationSources(d.id)),
              }))
            : [],
        async () => !!(await hub?.store.joined()),
        detailForRequest,
        (req) => {
          const principal = principals.get(req);
          if (!principal || principal.role === 'admin') {
            return {
              key: 'admin',
              includeCenter: true,
              devices: async () =>
                hub
                  ? (await hub.store.list()).map((d) => ({
                      id: d.id,
                      name: d.name,
                      role: 'node' as const,
                      online: hub.online(d.id),
                      ...creationFields(hub.pierCreationSources(d.id)),
                    }))
                  : [],
              filterCatalog: (list) => filterCatalogForPrincipal(list, principal),
            };
          }
          return {
            key: 'user:' + principal.id,
            includeCenter: false,
            devices: async () =>
              hub
                ? (await hub.store.list(principal.id)).map((d) => ({
                    id: d.id,
                    name: d.name,
                    role: 'node' as const,
                    online: hub.online(d.id),
                    ...creationFields(hub.pierCreationSources(d.id)),
                  }))
                : [],
            filterCatalog: (list) => filterCatalogForPrincipal(list, principal),
          };
        },
      );
      api.post('/workspace/sessions', async (req) => {
        const parsed = agentToolInputs.workspace_session_create.safeParse(req.body);
        if (!parsed.success) throw new PierError('invalid_request', '新会话请求无效。', 400);
        if (await hub?.store.joined())
          throw new PierError('workspace_requires_center', '请通过汇总中心新建会话。', 409);
        const { deviceId, mentions, pluginData, ...creation } = parsed.data;
        const principal = principals.get(req);
        if (principal?.role === 'user') {
          const target = await hub?.store.get(deviceId);
          if (!target) throw new PierError('device_not_found', '设备不存在。', 404);
          if (target.ownerId !== principal.id)
            throw new PierError('device_access_denied', '无权在该设备新建会话。', 403);
        }
        const localDeviceId = hub?.store.id ?? hostname();
        const isTargetRemote = deviceId !== localDeviceId;
        const resolveWorkspaceMentions = async (receiverHasMcp: boolean) =>
          mentions?.length
            ? await resolveAndFormatMentions({
                text: creation.text,
                mentions,
                receiverDeviceId: isTargetRemote ? deviceId : undefined,
                receiverHasMcp,
                service,
                directory,
                authorizeMention:
                  principal?.role === 'user'
                    ? (targetId) => authorizePrincipalSession(principal, 'mention', targetId, req)
                    : undefined,
              })
            : undefined;
        const resolvedMentions = await resolveWorkspaceMentions(!!creation.pierMcp);
        const withMentions = resolvedMentions ? resolvedMentions.text : creation.text;
        const contributedText = await applyCreatePromptContributors(
          withMentions,
          creation.pierMcp,
          pluginData,
          req,
        );
        const restricted = !isTargetRemote
          ? localCreation(req, { ...creation, text: contributedText }, pluginData)
          : undefined;
        let finalText = restricted?.text ?? contributedText;
        if (restricted?.restrictedPluginId && mentions?.length && creation.pierMcp) {
          const suffix = restricted.text.slice(contributedText.length);
          const resolvedRestricted = await resolveWorkspaceMentions(false);
          const restrictedContributed = await applyCreatePromptContributors(
            resolvedRestricted ? resolvedRestricted.text : creation.text,
            creation.pierMcp,
            pluginData,
            req,
          );
          finalText = restrictedContributed + suffix;
        }
        const effectiveCreation = {
          ...creation,
          ...(restricted ?? {}),
          text: finalText,
        };
        const receipt = isTargetRemote
          ? await (async () => {
              if (!(service instanceof FederatedService))
                throw new PierError('device_not_found', '设备不存在。', 404);
              return service.createRemoteSession(deviceId, effectiveCreation);
            })()
          : await (async () => {
              if (await hub?.store.operationRoute(effectiveCreation.requestId))
                throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
              return createNativeSession(
                service,
                journal,
                events,
                effectiveCreation,
                undefined,
                providerStore,
              );
            })();
        if (receipt.sessionId) {
          if (isTargetRemote && effectiveCreation.settings?.permissionMode) {
            await journal.rememberSessionPermissionMode(
              receipt.sessionId,
              effectiveCreation.settings.permissionMode,
            );
          }
          await notifySessionCreated({
            sessionId: receipt.sessionId,
            agent: effectiveCreation.agent,
            cwd: effectiveCreation.cwd,
            ...(isTargetRemote && { deviceId }),
            requestId: effectiveCreation.requestId,
            pierMcp: effectiveCreation.pierMcp,
            pluginData,
          });
        }
        return receipt;
      });
      async function dispatchCore(body: unknown, req: object) {
        const call = parseAgentToolCall(body);
        if (await hub?.store.joined()) {
          if (!node) throw new PierError('hub_unreachable', '此采集节点未启动设备连接。', 503);
          return node.callAgentTool(call);
        }
        const principal = principals.get(req);
        return executeAgentTool(call, principal ? { principal } : undefined);
      }
      api.get<{ Params: { agent: Agent } }>(
        '/sources/:agent/creation-capabilities',
        {
          schema: {
            params: {
              type: 'object',
              required: ['agent'],
              properties: { agent: { type: 'string', pattern: agentIdPattern.source } },
            },
          },
        },
        async (req) => service.creationCapabilities(req.params.agent),
      );
      api.get<{
        Params: { agent: Agent };
        Querystring: { cwd: string; provider?: string; deviceId?: string };
      }>(
        '/sources/:agent/create-models',
        {
          schema: {
            params: {
              type: 'object',
              required: ['agent'],
              properties: { agent: { type: 'string', pattern: agentIdPattern.source } },
            },
            querystring: {
              type: 'object',
              required: ['cwd'],
              additionalProperties: false,
              properties: {
                cwd: { type: 'string', minLength: 1, maxLength: 4096 },
                provider: { type: 'string', pattern: providerIdPattern.source },
                deviceId: { type: 'string', minLength: 1, maxLength: 128 },
              },
            },
          },
        },
        async (req) => {
          if (isRemoteDevice(req.query.deviceId)) {
            await assertDeviceOwner(req, req.query.deviceId!);
            if (!(service instanceof FederatedService))
              throw new PierError('device_not_found', '设备不存在。', 404);
            return service.remoteCreateModels(
              req.query.deviceId!,
              req.params.agent,
              req.query.cwd,
              req.query.provider,
            );
          }
          return req.query.provider && req.query.provider !== nativeProviderId
            ? providerStore.replyModels(req.query.provider)
            : service.createModels(req.params.agent, req.query.cwd);
        },
      );
      api.get<{ Params: { agent: Agent }; Querystring: { deviceId?: string } }>(
        '/sources/:agent/permission-modes',
        {
          schema: {
            params: {
              type: 'object',
              required: ['agent'],
              properties: { agent: { type: 'string', pattern: agentIdPattern.source } },
            },
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                deviceId: { type: 'string', minLength: 1, maxLength: 128 },
              },
            },
          },
        },
        async (req) => {
          if (isRemoteDevice(req.query.deviceId)) {
            await assertDeviceOwner(req, req.query.deviceId!);
            if (!(service instanceof FederatedService))
              throw new PierError('device_not_found', '设备不存在。', 404);
            return service.remotePermissionModes(req.query.deviceId!, req.params.agent);
          }
          return service.permissionModes(req.params.agent);
        },
      );
      api.get<{ Querystring: { includeHidden?: string } }>(
        '/sessions',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                includeHidden: { enum: ['true', 'false', '1', '0'] },
              },
            },
          },
        },
        async (req, reply) => {
          const principal = principals.get(req);
          const includeHidden =
            req.query.includeHidden === 'true' || req.query.includeHidden === '1';
          const rawResult = await directory.read();
          const result = await filterCatalogForPrincipal(rawResult, principal, { includeHidden });
          req.log.debug(
            { sessions: result.sessions.length, revision: result.catalog.revision, includeHidden },
            'pier.catalog.read',
          );
          reply.header('Cache-Control', 'private, no-store');
          const baseKey =
            principal?.role === 'user' ? 'sessions-v1/user/' + principal.id : 'sessions-v1';
          const discoveryKey = includeHidden ? baseKey + '/hidden' : baseKey;
          return writeDiscovery(req, reply, discoveryKey, { ...result, machineId: hostname() });
        },
      );
      api.post<{ Querystring: { includeHidden?: string } }>(
        '/sessions/refresh',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                includeHidden: { enum: ['true', 'false', '1', '0'] },
              },
            },
          },
        },
        async (req) => {
          requireAdmin(req);
          const includeHidden =
            req.query.includeHidden === 'true' || req.query.includeHidden === '1';
          const request = await events.requestCatalog();
          observer.wake();
          const refreshed = await directory.read(request);
          return {
            ...(await filterCatalogForPrincipal(refreshed, principals.get(req), { includeHidden })),
            machineId: hostname(),
          };
        },
      );
      api.post<{ Body: { sessionIds: string[] } }>(
        '/sessions/status',
        {
          bodyLimit: 32 * 1024,
          schema: { body: batchSessionStatusSchema },
        },
        async (req): Promise<{ statuses: SessionStatusSummary[] }> => {
          const principal = principals.get(req);
          const [catalog, archivedIds] = await Promise.all([
            directory.read(),
            journal.archivedSessionIds(archiveScopeForPrincipal(principal)),
          ]);
          const byId = new Map(catalog.sessions.map((s) => [s.id, s]));
          const statuses: SessionStatusSummary[] = [];
          for (const id of req.body.sessionIds) {
            if (principal?.role === 'user') {
              try {
                await authorizePrincipalSession(principal, 'read', id, req);
              } catch {
                statuses.push({ sessionId: id, found: false });
                continue;
              }
            }
            const found = byId.get(id);
            if (!found) {
              statuses.push({ sessionId: id, found: false });
              continue;
            }
            const storedDevice = found.device ? await hub?.store.get(found.device.id) : undefined;
            const meta = await journal.sessionIsolation(id);
            const lock = await journal.sessionPermissionLock(id);
            statuses.push({
              sessionId: id,
              found: true,
              title: found.title,
              agent: found.agent,
              cwd: found.cwd,
              updatedAt: found.updatedAt,
              activity: found.activity,
              ...(archivedIds.has(id) && { archived: true }),
              ...(meta && { visibility: meta.visibility }),
              ...(meta?.ephemeral && { ephemeral: true }),
              ...(lock && { maxPermissionMode: lock.maxPermissionMode }),
              ...(found.device && {
                device: {
                  id: found.device.id,
                  name: found.device.name,
                  online: found.device.online,
                  ...(storedDevice?.platform && { platform: storedDevice.platform }),
                },
              }),
            });
          }
          return { statuses };
        },
      );
      api.post<{
        Body: {
          agent: Agent;
          cwd: string;
          text: string;
          requestId: string;
          images?: ReplyImage[];
          settings?: ReplySettings;
          mentions?: SessionMention[];
          pierMcp?: PierMcpAccess;
          maxPermissionMode?: string;
          visibility?: SessionVisibility;
          ephemeral?: boolean;
          delegatedOwnerId?: string;
        };
      }>(
        '/sessions',
        {
          bodyLimit: Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 400_000,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['agent', 'cwd', 'text', 'requestId'],
              properties: {
                agent: { type: 'string', pattern: agentIdPattern.source },
                cwd: { type: 'string', minLength: 1, maxLength: 4096 },
                text: { type: 'string', maxLength: 64000 },
                requestId: { type: 'string', format: 'uuid' },
                images: replyImageSchema,
                settings: replySettingsSchema,
                mentions: sessionMentionsSchema,
                pierMcp: { type: 'string', enum: [...pierMcpAccessModes] },
                maxPermissionMode: { type: 'string', minLength: 1, maxLength: 64, pattern: '\\S' },
                visibility: { type: 'string', enum: [...sessionVisibilities] },
                ephemeral: { type: 'boolean' },
                delegatedOwnerId: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
                pluginData: { type: 'object', additionalProperties: true },
              },
            },
          },
        },
        async (req) => {
          requireAdmin(req);
          if (await hub?.store.operationRoute(req.body.requestId))
            throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
          const {
            mentions,
            pluginData,
            maxPermissionMode,
            visibility,
            ephemeral,
            delegatedOwnerId,
            ...rest
          } = req.body as typeof req.body & {
            pluginData?: Record<string, unknown>;
          };
          const trimmedMaxMode = maxPermissionMode?.trim() || undefined;
          let effectiveMaxMode = trimmedMaxMode;
          let effectiveSettings = rest.settings;
          if (trimmedMaxMode) {
            if (
              rest.settings?.permissionMode &&
              !isPermissionModeWithinCeiling(rest.settings.permissionMode, trimmedMaxMode)
            ) {
              throw new PierError(
                'permission_locked',
                '所选权限模式超出该会话的 maxPermissionMode 上限。',
                403,
              );
            }
            const availableModes = await service.permissionModes(rest.agent).catch(() => []);
            const resolvedCeiling =
              resolvePermissionModeForCeiling(trimmedMaxMode, availableModes) ?? trimmedMaxMode;
            effectiveMaxMode = resolvedCeiling;
            if (!rest.settings?.permissionMode) {
              effectiveSettings = { ...rest.settings, permissionMode: resolvedCeiling };
            } else if (
              availableModes.length > 0 &&
              !availableModes.some((mode) => mode.id === rest.settings!.permissionMode) &&
              isReadOnlyPermissionMode(rest.settings.permissionMode)
            ) {
              effectiveSettings = { ...rest.settings, permissionMode: resolvedCeiling };
            }
          }
          const resolveLocalMentions = async (receiverHasMcp: boolean) =>
            mentions?.length
              ? await resolveAndFormatMentions({
                  text: rest.text,
                  mentions,
                  receiverDeviceId: undefined,
                  receiverHasMcp,
                  service,
                  directory,
                })
              : undefined;
          const resolved = await resolveLocalMentions(!!rest.pierMcp);
          const withMentions = resolved ? resolved.text : rest.text;
          const contributedText = await applyCreatePromptContributors(
            withMentions,
            rest.pierMcp,
            pluginData,
            req,
          );
          const restricted = localCreation(
            req,
            {
              ...rest,
              ...(effectiveSettings && { settings: effectiveSettings }),
              text: contributedText,
            },
            pluginData,
          );
          let finalText = restricted?.text ?? contributedText;
          if (restricted?.restrictedPluginId && mentions?.length && rest.pierMcp) {
            const suffix = restricted.text.slice(contributedText.length);
            const resolvedRestricted = await resolveLocalMentions(false);
            const restrictedContributed = await applyCreatePromptContributors(
              resolvedRestricted ? resolvedRestricted.text : rest.text,
              rest.pierMcp,
              pluginData,
              req,
            );
            finalText = restrictedContributed + suffix;
          }
          const receipt = await createNativeSession(
            service,
            journal,
            events,
            {
              ...rest,
              ...(effectiveSettings && { settings: effectiveSettings }),
              ...restricted,
              text: finalText,
            },
            undefined,
            providerStore,
          );
          if (receipt.sessionId) {
            if (effectiveMaxMode) {
              await journal.lockSessionPermissionMode(receipt.sessionId, effectiveMaxMode);
            }
            if (
              visibility !== undefined ||
              ephemeral !== undefined ||
              delegatedOwnerId !== undefined
            ) {
              await journal.setSessionIsolation(receipt.sessionId, {
                ...(visibility !== undefined && { visibility }),
                ...(ephemeral !== undefined && { ephemeral }),
                ...(delegatedOwnerId !== undefined && {
                  delegatedOwnerId: delegatedOwnerId.trim(),
                }),
              });
            }
            await notifySessionCreated({
              sessionId: receipt.sessionId,
              agent: rest.agent,
              cwd: rest.cwd,
              requestId: rest.requestId,
              pierMcp: restricted?.pierMcp ?? rest.pierMcp,
              pluginData,
            });
          }
          return receipt;
        },
      );
      api.get<{ Params: { id: string }; Querystring: TranscriptReadOptions & { turns?: string } }>(
        '/sessions/:id',
        {
          schema: {
            params,
            querystring: {
              type: 'object',
              properties: { turns: historyTurnCounts, toolBodies: toolBodyMode },
            },
          },
        },
        async (req) => {
          const options = {
            recentTurns: req.query.turns ? Number(req.query.turns) : undefined,
            toolBodies: req.query.toolBodies,
          };
          const detail = await detailForRequest(
            req,
            await events.read(req.params.id, () => service.read(req.params.id, options)),
          );
          req.log.debug(
            {
              agent: detail.session.agent,
              access: detail.access.mode,
              messages: detail.messages.length,
              turns: detail.turns?.length,
              windowed: !!detail.history,
              activity: detail.session.activity?.state,
            },
            'pier.read',
          );
          return detail;
        },
      );
      api.patch<{ Params: { id: string }; Body: { title: string | null } | { archived: boolean } }>(
        '/sessions/:id',
        {
          bodyLimit: 8192,
          schema: { params, body: patchSessionSchema },
        },
        async (req): Promise<SessionRenameResult | SessionArchiveResult> => {
          if (shareGrants.has(req)) {
            throw new PierError('share_scope_denied', '当前分享权限仅限访问指定的单个会话。', 403);
          }
          if ('archived' in req.body) {
            const sessionId = req.params.id;
            const scope = archiveScopeForPrincipal(principals.get(req));
            if (req.body.archived) {
              const detail = await service.read(sessionId, {
                recentTurns: 1,
                toolBodies: 'on-demand',
              });
              if (!canArchiveSession(detail.session)) {
                throw new PierError(
                  'session_active',
                  '运行中、等待确认或状态未知的会话不能归档。',
                  409,
                );
              }
            } else {
              await resolveSessionForRename(sessionId);
            }
            const archived = await journal.setSessionArchived(sessionId, req.body.archived, scope);
            await events.notifyDirectoryChange();
            return { sessionId, archived };
          }
          const target = await resolveSessionForRename(req.params.id);
          const customTitle = await journal.setSessionTitle(req.params.id, req.body.title);
          const title = customTitle ?? (await target.getOriginalTitle());
          await events.notifyDirectoryChange();
          req.log.info(
            { session: req.params.id, hasCustomTitle: customTitle !== null },
            'pier.session.renamed',
          );
          return {
            sessionId: req.params.id,
            title,
            customTitle,
          };
        },
      );
      api.get<{
        Params: { id: string };
        Querystring: TranscriptReadOptions & { before: string; turns: string };
      }>(
        '/sessions/:id/history',
        {
          schema: {
            params,
            querystring: {
              type: 'object',
              additionalProperties: false,
              required: ['before', 'turns'],
              properties: {
                turns: historyTurnCounts,
                toolBodies: toolBodyMode,
                before: { type: 'string', minLength: 1, maxLength: historyLimits.cursorLength },
              },
            },
          },
        },
        async (req) => {
          const page = await service.readHistory(req.params.id, {
            before: req.query.before,
            turns: Number(req.query.turns),
            toolBodies: req.query.toolBodies,
          });
          req.log.debug(
            {
              messages: page.messages.length,
              turns: page.turns?.length,
              hasEarlier: !!page.history?.before,
            },
            'pier.history.read',
          );
          return page;
        },
      );
      api.get<{ Params: { id: string }; Querystring: ToolBodyRef }>(
        '/sessions/:id/tool-body',
        {
          schema: {
            params,
            querystring: {
              type: 'object',
              additionalProperties: false,
              required: ['turnId', 'itemId', 'revision'],
              properties: {
                turnId: { type: 'string', minLength: 1, maxLength: 256 },
                itemId: { type: 'string', minLength: 1, maxLength: 256 },
                revision: { type: 'string', pattern: '^[a-f0-9]{64}$' },
              },
            },
          },
        },
        async (req) => {
          const body = await service.readToolBody(req.params.id, req.query);
          req.log.debug({ turn: req.query.turnId, item: req.query.itemId }, 'pier.tool_body.read');
          return body;
        },
      );
      api.get<{ Params: { id: string } }>(
        '/sessions/:id/live',
        { schema: { params } },
        async (req) => {
          const { id } = req.params;
          if (service instanceof FederatedService && parseRemote(id)) return service.remoteLive(id);
          await service.authorize(id);
          return await events.readLive(id);
        },
      );
      api.get<{ Params: { id: string } }>(
        '/sessions/:id/models',
        { schema: { params } },
        async (req) => service.replyModels(req.params.id),
      );
      api.get<{ Params: { id: string } }>(
        '/sessions/:id/permission-modes',
        { schema: { params } },
        async (req) => {
          const modes = await service.sessionPermissionModes(req.params.id);
          const lock = await journal.sessionPermissionLock(req.params.id);
          if (!lock) return modes;
          return modes.filter((mode) =>
            isPermissionModeWithinCeiling(mode.id, lock.maxPermissionMode),
          );
        },
      );
      api.post<{
        Params: { id: string };
        Body: {
          text: string;
          requestId: string;
          images?: ReplyImage[];
          settings?: ReplySettings;
          delivery?: TurnDelivery;
          mentions?: SessionMention[];
          actor?: 'agent';
        };
      }>(
        '/sessions/:id/messages',
        {
          schema: { params, body },
          bodyLimit: Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 400_000,
        },
        async (req) => {
          if (req.body.actor === 'agent') requireAdmin(req);
          const { text: rawText, requestId, images, settings, mentions, delivery } = req.body;
          if (delivery && shareGrants.has(req))
            throw new PierError('share_scope_denied', '分享链接不支持引导或排队。', 403);
          assertMentionsAllowed(shareGrants.has(req), mentions);
          if (!rawText.trim() && !images?.length && !mentions?.length)
            throw new PierError('invalid_request', '请填写消息或添加图片。', 400);
          let text = rawText;
          let cachedCatalog: SessionList | undefined;
          const loadCatalogOnce = async () => {
            if (!cachedCatalog) {
              cachedCatalog = await directory.read().catch(() => ({
                sessions: [],
                issues: [],
                catalog: { revision: 0 },
              }));
            }
            return cachedCatalog;
          };
          if (mentions?.length) {
            const principal = principals.get(req);
            const catalog = await loadCatalogOnce();
            const receiver = catalog.sessions.find((s) => s.id === req.params.id);
            const resolved = await resolveAndFormatMentions({
              text: rawText,
              mentions,
              receiverSessionId: req.params.id,
              receiverDeviceId: parseRemote(req.params.id)?.device ?? receiver?.device?.id,
              receiverHasMcp:
                !!receiver?.pierMcp &&
                !journal.sessionCredentials.isRestrictedSession(req.params.id),
              service,
              directory,
              authorizeMention:
                principal?.role === 'user'
                  ? (targetId) => authorizePrincipalSession(principal, 'mention', targetId, req)
                  : undefined,
            });
            text = resolved.text;
          }
          const isHumanSend =
            req.body.actor !== 'agent' &&
            !isInternalAgentToolRequest(req.headers) &&
            !isInternalAutomationRequest(req.headers);
          let onSendDelivered: Array<() => void | Promise<void>> = [];
          if (!shareGrants.has(req) && sendPromptContributors.length > 0) {
            const catalog = await loadCatalogOnce();
            const receiver = catalog.sessions.find((s) => s.id === req.params.id);
            const contributed = await applySendPromptContributors({
              sessionId: req.params.id,
              text,
              requestId,
              pierMcp: receiver?.pierMcp,
              isHumanSend,
            });
            text = contributed.text;
            onSendDelivered = contributed.onDelivered;
          }
          if (isHumanSend) {
            for (const listener of [...humanSendListeners]) {
              listener(req.params.id);
            }
          }
          const commitSendDelivered = async () => {
            for (const cb of onSendDelivered) {
              try {
                await cb();
              } catch {
                req.log.error(
                  { requestId, sessionId: req.params.id },
                  'pier.plugin.delivery_hook_failed',
                );
                throw new PierError(
                  'plugin_delivery_hook_failed',
                  '消息已投递，插件处理失败。请按操作标识核对回执。',
                  500,
                );
              }
            }
          };
          const restoreArchivedSession = async () => {
            if (shareGrants.has(req)) return;
            const scope = archiveScopeForPrincipal(principals.get(req));
            try {
              if (await journal.isSessionArchived(req.params.id, scope)) {
                await journal.setSessionArchived(req.params.id, false, scope);
                await events.notifyDirectoryChange();
              }
            } catch (err) {
              req.log.warn(
                {
                  session: req.params.id,
                  code: err instanceof PierError ? err.code : 'archive_restore_failed',
                },
                'pier.session.archive_restore_failed',
              );
            }
          };
          const effectiveSettings = await enforceMessagePermissionCeiling(
            req.params.id,
            settings,
            delivery,
          );
          const dispatch = async (send: (begin: () => void) => Promise<Receipt>) => {
            const target = { sessionId: req.params.id, requestId };
            const mode = delivery?.mode ?? 'start';
            let started = false;
            const begin = () => {
              if (!isHumanSend || !humanSendLifecycleListeners.size) return;
              started = true;
              emitHumanSend({
                ...target,
                phase: 'dispatching',
                delivery: mode,
                textPreview: rawText.slice(0, 240),
              });
            };
            try {
              const receipt = await send(begin);
              if (started)
                emitHumanSend({ ...target, phase: 'delivered', delivery: mode, receipt });
              return receipt;
            } catch (error) {
              if (!started) throw error;
              const code = error instanceof PierError ? error.code : 'delivery_unknown';
              emitHumanSend({
                ...target,
                phase: 'failed',
                code,
                deliveryUnknown: code === 'delivery_unknown',
              });
              throw error;
            }
          };
          if (service instanceof FederatedService && parseRemote(req.params.id)) {
            const remoteReceipt = await dispatch((begin) => {
              begin();
              return service.dispatchRemote(req.params.id, 'message', requestId, {
                text,
                ...(delivery && { delivery }),
                ...(images?.length && { images }),
                ...(effectiveSettings && { settings: effectiveSettings }),
              }) as Promise<Receipt>;
            });
            if (effectiveSettings?.permissionMode) {
              await journal.rememberSessionPermissionMode(
                req.params.id,
                effectiveSettings.permissionMode,
              );
            }
            await commitSendDelivered();
            await restoreArchivedSession();
            return remoteReceipt;
          }
          if (await hub?.store.operationRoute(requestId))
            throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
          // Authorize before serving a retained receipt, including after a change of project scope.
          const { cwd, agent, deliver } = await service.prepareSend(
            req.params.id,
            text,
            images,
            effectiveSettings,
            requestId,
            delivery,
          );
          const fingerprints = images?.length ? await validateReplyImages(images) : undefined;
          const receipt = await dispatch((begin) =>
            journal.dispatch(
              req.params.id,
              text,
              requestId,
              () => {
                // Only the journal claim owner dispatches. Replays cannot invalidate a live send.
                begin();
                req.log.info(
                  { session: req.params.id, operationId: requestId },
                  'pier.send.dispatch',
                );
                return deliver((update) => {
                  void events.stream({ id: req.params.id, cwd, agent }, requestId, update);
                });
              },
              { cwd, kind: 'message', images: fingerprints, settings: effectiveSettings, delivery },
            ),
          );
          await commitSendDelivered();
          await restoreArchivedSession();
          req.log.info(
            {
              session: req.params.id,
              operationId: requestId,
              nativeTurn: receipt.turnId,
              turnStatus: receipt.turnStatus,
            },
            'pier.send.acknowledged',
          );
          return receipt;
        },
      );
      api.post<{
        Params: { id: string };
        Body: {
          text?: string;
          images?: ReplyImage[];
          settings?: ReplySettings;
          mentions?: SessionMention[];
          pierMcp?: PierMcpAccess;
          maxPermissionMode?: string | null;
          visibility?: SessionVisibility;
          ephemeral?: boolean;
          delegatedOwnerId?: string;
          requestId: string;
        };
      }>(
        '/sessions/:id/fork',
        {
          bodyLimit: Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 400_000,
          schema: { params, body: forkBodySchema },
        },
        async (req) => {
          const {
            text: rawText,
            images,
            settings,
            mentions,
            pierMcp,
            maxPermissionMode,
            visibility,
            ephemeral,
            delegatedOwnerId,
            requestId,
          } = req.body;
          assertMentionsAllowed(shareGrants.has(req), mentions);
          const principal = principals.get(req);
          const sourceId = req.params.id;
          const parentLock = await journal.sessionPermissionLock(sourceId);
          if (maxPermissionMode === null) {
            if (parentLock) {
              throw new PierError(
                'permission_locked',
                '源会话已锁定权限上限，禁止解除权限上限锁。',
                403,
              );
            }
            throw new PierError('invalid_request', 'maxPermissionMode 不能为空值。', 400);
          }
          const requestedMode = settings?.permissionMode?.trim() || undefined;
          const requestedMax = maxPermissionMode?.trim() || undefined;
          if (
            requestedMax &&
            requestedMode &&
            !isPermissionModeWithinCeiling(requestedMode, requestedMax)
          ) {
            throw new PierError(
              'permission_locked',
              '所选权限模式超出该会话的 maxPermissionMode 上限。',
              403,
            );
          }
          const isExplicitlyReadOnly =
            (requestedMax !== undefined && isReadOnlyPermissionMode(requestedMax)) ||
            (requestedMax === undefined &&
              requestedMode !== undefined &&
              isReadOnlyPermissionMode(requestedMode));
          const isExplicitlyNonReadOnly =
            (requestedMode !== undefined && !isReadOnlyPermissionMode(requestedMode)) ||
            (requestedMax !== undefined && !isReadOnlyPermissionMode(requestedMax));

          let authorizedViaReadOnlyFork = false;
          if (principal?.role === 'user') {
            if (isExplicitlyNonReadOnly) {
              const hasReply = await checkPrincipalSession(principal, 'reply', sourceId, req);
              if (!hasReply) {
                const hasForkReadOnly = await checkPrincipalSession(
                  principal,
                  'fork-readonly',
                  sourceId,
                  req,
                );
                if (hasForkReadOnly) {
                  throw new PierError(
                    'permission_locked',
                    '当前仅有只读 Fork 权限，禁止以非只读权限模式 Fork 会话。',
                    403,
                  );
                }
                throw new PierError('session_access_denied', '无权访问此会话。', 403);
              }
            } else if (isExplicitlyReadOnly) {
              const hasForkReadOnly = await checkPrincipalSession(
                principal,
                'fork-readonly',
                sourceId,
                req,
              );
              if (hasForkReadOnly) {
                authorizedViaReadOnlyFork = true;
              } else {
                const hasReply = await checkPrincipalSession(principal, 'reply', sourceId, req);
                if (!hasReply) {
                  throw new PierError('session_access_denied', '无权访问此会话。', 403);
                }
              }
            } else {
              const hasReply = await checkPrincipalSession(principal, 'reply', sourceId, req);
              if (!hasReply) {
                const hasForkReadOnly = await checkPrincipalSession(
                  principal,
                  'fork-readonly',
                  sourceId,
                  req,
                );
                if (hasForkReadOnly) {
                  authorizedViaReadOnlyFork = true;
                } else {
                  throw new PierError('session_access_denied', '无权访问此会话。', 403);
                }
              }
            }
          }

          if (parentLock) {
            if (
              requestedMode &&
              !isPermissionModeWithinCeiling(requestedMode, parentLock.maxPermissionMode)
            ) {
              throw new PierError(
                'permission_locked',
                '源会话已锁定权限上限，Fork 不得突破该上限。',
                403,
              );
            }
            if (
              requestedMax &&
              !isPermissionModeWithinCeiling(requestedMax, parentLock.maxPermissionMode)
            ) {
              throw new PierError(
                'permission_locked',
                '源会话已锁定权限上限，Fork 不得解除或提高该上限。',
                403,
              );
            }
          }

          const targetCeiling = authorizedViaReadOnlyFork
            ? (requestedMax ?? requestedMode ?? 'read-only')
            : (requestedMax ??
              (isExplicitlyReadOnly ? requestedMode : undefined) ??
              parentLock?.maxPermissionMode);

          let effectiveSettings = settings;
          let effectiveMaxPermissionMode: string | undefined;
          if (targetCeiling) {
            const availableModes = await service.sessionPermissionModes(sourceId).catch(() => []);
            const resolvedCeiling =
              resolvePermissionModeForCeiling(targetCeiling, availableModes) ?? targetCeiling;
            let resolvedPermissionMode = requestedMode;
            if (!resolvedPermissionMode) {
              resolvedPermissionMode = resolvedCeiling;
            } else if (
              availableModes.length > 0 &&
              !availableModes.some((mode) => mode.id === resolvedPermissionMode) &&
              isReadOnlyPermissionMode(resolvedPermissionMode)
            ) {
              resolvedPermissionMode =
                resolvePermissionModeForCeiling(resolvedPermissionMode, availableModes) ??
                resolvedPermissionMode;
            }
            effectiveMaxPermissionMode = resolvedCeiling;
            effectiveSettings = { ...settings, permissionMode: resolvedPermissionMode };
          }

          const trimmedDelegated = delegatedOwnerId?.trim() || undefined;
          const isLockedReadOnly = Boolean(
            effectiveMaxPermissionMode && isReadOnlyPermissionMode(effectiveMaxPermissionMode),
          );
          if (principal?.role === 'user' && trimmedDelegated !== undefined) {
            if (trimmedDelegated !== principal.id) {
              throw new PierError(
                'forbidden',
                '普通用户禁止将 delegatedOwnerId 指定为其他用户。',
                403,
              );
            }
            if (!isLockedReadOnly) {
              throw new PierError(
                'forbidden',
                '普通用户仅可在只读 Fork 场景下指定 delegatedOwnerId。',
                403,
              );
            }
          }
          const sourceOwnerId = (await resolveSessionOwner(hub, sourceId)).ownerId;
          const effectiveDelegatedOwnerId =
            trimmedDelegated ??
            (principal?.role === 'user' && isLockedReadOnly && sourceOwnerId !== principal.id
              ? principal.id
              : undefined);

          let text = rawText;
          if (mentions?.length) {
            const catalog = await directory.read().catch(() => ({ sessions: [] }));
            const receiver = catalog.sessions.find((s) => s.id === sourceId);
            const resolved = await resolveAndFormatMentions({
              text: rawText ?? '',
              mentions,
              receiverSessionId: sourceId,
              receiverDeviceId: parseRemote(sourceId)?.device ?? receiver?.device?.id,
              receiverHasMcp:
                !journal.sessionCredentials.isRestrictedSession(sourceId) &&
                !!(pierMcp ?? receiver?.pierMcp),
              service,
              directory,
              authorizeMention:
                principal?.role === 'user'
                  ? (targetId) => authorizePrincipalSession(principal, 'mention', targetId, req)
                  : undefined,
            });
            text = resolved.text;
          }

          const persistForkSecurity = async (forkedSessionId: string | undefined) => {
            if (!forkedSessionId) return;
            if (effectiveMaxPermissionMode) {
              await journal.lockSessionPermissionMode(forkedSessionId, effectiveMaxPermissionMode);
            }
            if (effectiveSettings?.permissionMode) {
              await journal.rememberSessionPermissionMode(
                forkedSessionId,
                effectiveSettings.permissionMode,
              );
            }
            if (
              visibility !== undefined ||
              ephemeral !== undefined ||
              effectiveDelegatedOwnerId !== undefined
            ) {
              await journal.setSessionIsolation(forkedSessionId, {
                ...(visibility !== undefined && { visibility }),
                ...(ephemeral !== undefined && { ephemeral }),
                ...(effectiveDelegatedOwnerId !== undefined && {
                  delegatedOwnerId: effectiveDelegatedOwnerId,
                }),
              });
            }
          };

          if (service instanceof FederatedService && parseRemote(sourceId)) {
            const remoteReceipt = await service.remoteFork(sourceId, {
              text,
              images,
              settings: effectiveSettings,
              pierMcp,
              requestId,
            });
            await persistForkSecurity(remoteReceipt.sessionId);
            return remoteReceipt;
          }
          if (await hub?.store.operationRoute(requestId))
            throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
          const prepared = await service.prepareFork(sourceId, {
            text,
            images,
            settings: effectiveSettings,
            pierMcp,
            requestId,
          });
          const fingerprints = images?.length ? await validateReplyImages(images) : undefined;
          const receipt = await journal.dispatch(
            prepared.session,
            text ?? '',
            requestId,
            () => {
              req.log.info(
                {
                  sourceSession: sourceId,
                  operationId: requestId,
                  provider: effectiveSettings?.provider,
                },
                'pier.fork.dispatch',
              );
              return prepared.deliver((id, update) => {
                void events.stream(
                  { id, cwd: prepared.cwd, agent: prepared.agent },
                  requestId,
                  update,
                );
              });
            },
            {
              cwd: prepared.cwd,
              kind: 'fork',
              images: fingerprints,
              settings: effectiveSettings,
              creation: true,
              sourceSession: sourceId,
              pierMcp,
            },
          );
          await persistForkSecurity(receipt.sessionId);
          observer.wake();
          req.log.info(
            {
              sourceSession: sourceId,
              forkedSession: receipt.sessionId,
              operationId: requestId,
              provider: effectiveSettings?.provider,
            },
            'pier.fork.acknowledged',
          );
          return receipt;
        },
      );
      api.post<{ Params: { id: string }; Body: { turnId: string; requestId: string } }>(
        '/sessions/:id/interrupt',
        {
          schema: {
            params,
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['turnId', 'requestId'],
              properties: {
                turnId: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
                requestId: { type: 'string', format: 'uuid' },
              },
            },
          },
        },
        async (req) => {
          const { turnId, requestId } = req.body;
          if (service instanceof FederatedService && parseRemote(req.params.id))
            return service.dispatchRemote(req.params.id, 'interrupt', requestId, { turnId });
          if (await hub?.store.operationRoute(requestId))
            throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
          const { cwd, deliver } = await service.prepareInterrupt(req.params.id, turnId);
          const receipt = await journal.dispatch(req.params.id, turnId, requestId, deliver, {
            cwd,
            kind: 'interrupt',
          });
          req.log.info(
            { session: req.params.id, operationId: requestId, nativeTurn: turnId },
            'pier.interrupt.acknowledged',
          );
          return receipt;
        },
      );
      api.post<{ Params: { id: string } }>(
        '/sessions/:id/questions/answer',
        { schema: { params }, bodyLimit: 1024 * 1024 },
        async (req) => {
          const { requestId, ...response } = parseQuestionSubmission(req.body);
          const { id } = req.params;
          if (service instanceof FederatedService && parseRemote(id))
            return service.dispatchRemote(id, 'question', requestId, response);
          if (await hub?.store.operationRoute(requestId))
            throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
          return answerNativeQuestion(service, journal, id, requestId, response);
        },
      );
      // Inspection is an explicit join to the original owner and may subscribe this client.
      api.post<{ Params: { id: string } }>(
        '/sessions/:id/approvals/inspect',
        { schema: { params } },
        async (req) => service.inspectApprovals(req.params.id),
      );
      api.post<{
        Params: { id: string };
        Body: { key: string; decision: 'accept' | 'decline'; requestId: string };
      }>(
        '/sessions/:id/approvals/decision',
        {
          schema: {
            params,
            body: {
              type: 'object',
              required: ['key', 'decision', 'requestId'],
              additionalProperties: false,
              properties: {
                key: { type: 'string', minLength: 1, maxLength: 4096 },
                decision: { enum: ['accept', 'decline'] },
                requestId: { type: 'string', format: 'uuid' },
              },
            },
          },
        },
        async (req) => {
          const { key, decision, requestId } = req.body;
          const lock = await journal.sessionPermissionLock(req.params.id);
          if (lock && isReadOnlyPermissionMode(lock.maxPermissionMode) && decision === 'accept') {
            throw new PierError(
              'permission_locked',
              '该会话已锁定为只读权限上限，禁止批准提权或写入操作。',
              403,
            );
          }
          if (service instanceof FederatedService && parseRemote(req.params.id)) {
            await service.dispatchRemote(req.params.id, 'approval', requestId, { key, decision });
            return { ok: true };
          }
          if (await hub?.store.operationRoute(requestId))
            throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
          const { cwd, deliver } = await service.prepareDecision(req.params.id, key, decision);
          await journal.dispatch(
            req.params.id,
            JSON.stringify([key, decision]),
            requestId,
            deliver,
            {
              cwd,
              kind: 'approval',
            },
          );
          req.log.info(
            { session: req.params.id, operationId: requestId, decision },
            'pier.approval.returned',
          );
          return { ok: true };
        },
      );
      api.post<{
        Params: { id: string };
        Body: { until?: SessionWaitUntil; afterCursor?: number; timeoutSeconds?: number };
      }>(
        '/sessions/:id/wait',
        {
          bodyLimit: 4096,
          schema: { params, body: sessionWaitSchema },
        },
        async (req, reply): Promise<SessionWaitResult> => {
          const sessionId = req.params.id;
          const until: SessionWaitUntil = req.body?.until ?? 'turn_end';
          const timeoutSeconds = req.body?.timeoutSeconds ?? 30;
          const startCursor = (await events.bounds()).last;
          const detail = await service.read(sessionId, { recentTurns: 1, toolBodies: 'on-demand' });
          let activity: Activity = detail.session.activity;
          let seenCursor = req.body?.afterCursor ?? startCursor;

          const scanReplay = async (): Promise<SessionWaitResult | undefined> => {
            while (true) {
              const page = await events.replay(seenCursor, sessionId);
              if (page.reset !== undefined) {
                seenCursor = page.reset;
                return undefined;
              }
              for (const row of page.rows) {
                seenCursor = row.event.cursor;
                if (row.event.activity) activity = row.event.activity;
                const reason = matchesWaitEvent(until, row.event);
                if (reason) {
                  return {
                    sessionId,
                    matched: true,
                    timedOut: false,
                    reason,
                    activity: activityAfterEvent(row.event, activity),
                    cursor: row.event.cursor,
                  };
                }
              }
              if (page.rows.length < 128) return undefined;
            }
          };

          if (req.body?.afterCursor !== undefined) {
            const matched = await scanReplay();
            if (matched) return matched;
          }
          if (until === 'idle' && activity.state === 'idle') {
            return {
              sessionId,
              matched: true,
              timedOut: false,
              reason: 'already_idle',
              activity,
              cursor: (await events.bounds()).last,
            };
          }
          if (until === 'approval' && activity.state === 'waiting-approval') {
            return {
              sessionId,
              matched: true,
              timedOut: false,
              reason: 'already_waiting_approval',
              activity,
              cursor: (await events.bounds()).last,
            };
          }

          return await new Promise<SessionWaitResult>((resolve) => {
            let settled = false;
            const grant = shareGrants.get(req);
            let timer: NodeJS.Timeout | undefined;
            let poll: NodeJS.Timeout | undefined;
            let unsubscribe: (() => void) | undefined;
            let unsubscribeBus: (() => void) | undefined;

            const finish = (result: SessionWaitResult) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              if (poll) clearInterval(poll);
              unsubscribe?.();
              unsubscribeBus?.();
              shutdown.signal.removeEventListener('abort', onAbort);
              reply.raw.removeListener('close', onClose);
              resolve(result);
            };
            const onAbort = () =>
              finish({
                sessionId,
                matched: false,
                timedOut: true,
                reason: 'aborted',
                activity,
                cursor: seenCursor,
              });
            const onClose = () => {
              if (!reply.raw.writableEnded) onAbort();
            };

            let checking = false;
            const checkReplay = () => {
              if (checking || settled) return;
              checking = true;
              void (async () => {
                try {
                  if (grant && !(await journal.resolveShareSession(grant.token))) {
                    finish({
                      sessionId,
                      matched: false,
                      timedOut: true,
                      reason: 'revoked',
                      activity,
                      cursor: seenCursor,
                    });
                    return;
                  }
                  const hit = await scanReplay();
                  if (hit) finish(hit);
                } finally {
                  checking = false;
                }
              })();
            };

            unsubscribe = events.subscribe(({ event }) => {
              if (event.source === 'plugin') return;
              if (event.sessionId !== sessionId || event.cursor <= seenCursor) return;
              seenCursor = event.cursor;
              if (event.activity) activity = event.activity;
              const reason = matchesWaitEvent(until, event);
              if (reason) {
                finish({
                  sessionId,
                  matched: true,
                  timedOut: false,
                  reason,
                  activity: activityAfterEvent(event, activity),
                  cursor: event.cursor,
                });
              }
            });
            unsubscribeBus = eventBus.subscribe((message) => {
              if (
                message.type === 'event.appended' &&
                (!message.sessionId || message.sessionId === sessionId)
              ) {
                checkReplay();
              }
            });

            if (shutdown.signal.aborted) {
              onAbort();
              return;
            }
            checkReplay();

            shutdown.signal.addEventListener('abort', onAbort, { once: true });
            reply.raw.once('close', onClose);
            poll = setInterval(checkReplay, 500);
            poll.unref();
            timer = setTimeout(() => {
              void (async () => {
                const last = await events.bounds().then(
                  (b) => b.last,
                  () => seenCursor,
                );
                finish({
                  sessionId,
                  matched: false,
                  timedOut: true,
                  reason: 'timeout',
                  activity,
                  cursor: Math.max(seenCursor, last),
                });
              })();
            }, timeoutSeconds * 1000);
            timer.unref();
          });
        },
      );
      api.get<{ Params: { requestId: string } }>(
        '/operations/:requestId',
        {
          schema: {
            params: {
              type: 'object',
              required: ['requestId'],
              properties: { requestId: { type: 'string', format: 'uuid' } },
            },
          },
        },
        async (req) => {
          const grant = shareGrants.get(req);
          const principal = principals.get(req);
          const operation = await readRecordedOperation(req.params.requestId);
          if (grant && operation.sessionId !== grant.sessionId)
            throw new PierError('share_scope_denied', '当前分享权限仅限访问指定的单个会话。', 403);
          if (principal?.role === 'user') {
            await authorizePrincipalSession(principal, 'read', operation.sessionId, req);
          }
          return operation;
        },
      );
      api.get<{ Params: { id: string } }>(
        '/sessions/:id/grants',
        { schema: { params } },
        async (req) => {
          await verifyShareableSession(req.params.id);
          return journal.listSessionGrants(req.params.id);
        },
      );
      api.post<{
        Params: { id: string };
        Body: { mode?: ShareMode; ttlSeconds?: number; subject?: string };
      }>(
        '/sessions/:id/grants',
        {
          bodyLimit: 4096,
          schema: { params, body: createGrantSchema },
        },
        async (req) => {
          await verifyShareableSession(req.params.id);
          const mode: ShareMode = req.body?.mode ?? 'read-only';
          return journal.issueSessionGrant(req.params.id, mode, {
            ttlSeconds: req.body?.ttlSeconds,
            subject: req.body?.subject,
          });
        },
      );
      api.delete<{ Params: { id: string; grantId: string } }>(
        '/sessions/:id/grants/:grantId',
        { schema: { params: sessionGrantParams } },
        async (req) => {
          if (!(await journal.revokeSessionGrant(req.params.id, req.params.grantId)))
            throw new PierError('grant_not_found', '该会话授权凭证不存在。', 404);
          return { ok: true };
        },
      );
      api.get<{ Params: { id: string } }>(
        '/sessions/:id/shares',
        { schema: { params } },
        async (req) => {
          await verifyShareableSession(req.params.id);
          return journal.listSessionShares(req.params.id);
        },
      );
      api.post<{
        Params: { id: string };
        Body: { password: string; mode?: ShareMode; ttlHours?: number | null };
      }>(
        '/sessions/:id/shares',
        {
          bodyLimit: 8192,
          schema: { params, body: createShareSchema },
        },
        async (req) => {
          await verifyShareableSession(req.params.id);
          const mode: ShareMode = req.body.mode ?? 'read-only';
          const verifier = await hashNewPassword(req.body.password);
          const expiresAtMs =
            req.body.ttlHours != null
              ? Date.now() + Math.round(req.body.ttlHours * 3600 * 1000)
              : null;
          return journal.createSessionShare(req.params.id, mode, verifier, expiresAtMs);
        },
      );
      api.patch<{ Params: { id: string; shareId: string }; Body: { password: string } }>(
        '/sessions/:id/shares/:shareId',
        {
          bodyLimit: 8192,
          schema: { params: sessionShareParams, body: sharePasswordSchema },
        },
        async (req) => {
          await verifyShareableSession(req.params.id);
          const verifier = await hashNewPassword(req.body.password);
          if (
            !(await journal.updateSessionSharePassword(req.params.id, req.params.shareId, verifier))
          )
            throw new PierError('share_not_found', '该分享链接不存在或已过期。', 404);
          return { ok: true };
        },
      );
      api.delete<{ Params: { id: string; shareId: string } }>(
        '/sessions/:id/shares/:shareId',
        { schema: { params: sessionShareParams } },
        async (req) => {
          if (!(await journal.revokeSessionShare(req.params.id, req.params.shareId)))
            throw new PierError('share_not_found', '该分享链接不存在。', 404);
          return { ok: true };
        },
      );
      await syncWorkspaceInfo(false);
      await localNodeRuntime.init();
      await registry.register(api, extensionHost, pluginBindings, requireAdmin, dispatchCore);
      api.get('/plugins/diagnostics', async (req) => {
        requireAdmin(req);
        return {
          loaded: registry.loadedIds(),
          failures: await collectPluginFailures(),
        };
      });
      for (const reg of extensionRouteRegistrations) {
        await api.register(async (extApi) => {
          extApi.addHook('onRoute', (options) => {
            options.config = { ...options.config, [routeOwner]: reg.pluginId };
          });
          if (reg.authenticateRequest || reg.allowRequestAs?.length) {
            const declaredRequestAs = new Set(
              (reg.allowRequestAs ?? []).map(
                (entry) =>
                  `${entry.method.toUpperCase()}:/api${entry.path.startsWith('/') ? entry.path : '/' + entry.path}`,
              ),
            );
            extApi.addHook('onRoute', (routeOptions) => {
              const methods = Array.isArray(routeOptions.method)
                ? routeOptions.method
                : [routeOptions.method];
              for (const method of methods) {
                const upper = method.toUpperCase();
                const key = `${upper}:${routeOptions.url}`;
                if (reg.authenticateRequest) {
                  if (pluginRouteAuthenticators.has(key)) {
                    throw new Error('Duplicate plugin route authenticator: ' + key);
                  }
                  pluginRouteAuthenticators.set(key, {
                    pluginId: reg.pluginId,
                    authenticate: reg.authenticateRequest,
                  });
                }
                if (declaredRequestAs.has(key)) {
                  allowedRequestAsRouteTemplates.add(key);
                  requestAsAllowlist.push({
                    method: upper,
                    pattern: compilePluginRoutePattern(routeOptions.url),
                  });
                }
              }
            });
          }
          extApi.addHook('onRequest', async (req) => {
            if (pluginAuthenticated.get(req) === reg.pluginId) return;
            if (!reg.allowUserPrincipals) {
              requireAdmin(req);
              return;
            }
            if (!principals.has(req)) {
              throw new PierError('forbidden', '无权访问此扩展接口。', 403);
            }
          });
          try {
            reg.register(extApi);
          } catch (error) {
            registry.unsubscribe(reg.pluginId);
            const message = error instanceof Error ? error.message : String(error);
            const hint = formatPluginRemediationHint(reg.pluginId);
            routePluginFailures.push({
              id: reg.pluginId,
              module: reg.pluginId,
              error: `Plugin route registration failed: ${message}`,
              hint,
              stage: 'server',
            });
            app.log.warn(
              {
                pluginId: reg.pluginId,
                module: reg.pluginId,
                stage: 'server',
                error: message,
                hint,
              },
              'pier.plugin.load_failed',
            );
          }
        });
      }
      applyWorkspaceInfo(joinedHubId, true);
      for (const wsReg of extensionWebSocketRegistrations) {
        pluginWsRoutes.set(wsReg.fullUrl, wsReg);
        api.get(wsReg.path, { websocket: true }, (socket, req) => {
          const principal = principals.get(req);
          const ticket = wsConsumedTickets.get(req);
          if (!principal) {
            socket.close(4001, 'unauthorized');
            return;
          }
          let boundDeviceId = ticket?.deviceId;
          let closed = false;
          let closeInfo: { code?: number; reason?: string; revoked: boolean } | undefined;
          const abortController = new AbortController();
          const closeListeners = new Set<
            (info: { code?: number; reason?: string; revoked: boolean }) => void
          >();
          const finish = (info: { code?: number; reason?: string; revoked: boolean }) => {
            if (closed) return;
            closed = true;
            closeInfo = info;
            wsReg.activeConnections.delete(activeEntry);
            activePluginWsConnections.delete(activeEntry);
            abortController.abort();
            const listeners = [...closeListeners];
            closeListeners.clear();
            for (const listener of listeners) {
              try {
                listener(info);
              } catch {
                /* isolate close listener errors */
              }
            }
          };
          const closeSocket = (code = 1000, reason?: string, revoked = false) => {
            const validCode = code >= 1000 && code <= 4999 ? code : 1000;
            try {
              if (socket.readyState === socket.OPEN) {
                socket.close(validCode, reason?.slice(0, 120));
              } else if (socket.readyState === socket.CONNECTING) {
                socket.terminate();
              }
            } catch {
              try {
                socket.terminate();
              } catch {
                /* ignore */
              }
            }
            finish({ code: validCode, reason, revoked });
          };
          const activeEntry: ActivePluginWsEntry = {
            principal,
            getDeviceId: () => boundDeviceId,
            metadata: ticket?.metadata,
            revoke: (code, reason) => closeSocket(code, reason, true),
          };
          wsReg.activeConnections.add(activeEntry);
          activePluginWsConnections.add(activeEntry);
          socket.once('close', (code, reasonBuf) => {
            const reason = reasonBuf?.length ? reasonBuf.toString('utf8') : undefined;
            finish({ code, reason, revoked: false });
          });
          socket.on('error', () => {
            finish({ code: 1011, reason: 'socket error', revoked: false });
          });
          const conn: PierPluginWebSocketConnection = {
            socket,
            request: req,
            principal,
            ...(ticket && { ticket }),
            get deviceId() {
              return boundDeviceId;
            },
            signal: abortController.signal,
            close(code = 1000, reason?: string) {
              closeSocket(code, reason, false);
            },
            onClose(listener) {
              if (closed) {
                listener(closeInfo ?? { revoked: false });
                return () => {};
              }
              closeListeners.add(listener);
              return () => {
                closeListeners.delete(listener);
              };
            },
            bindDevice(deviceId: string) {
              boundDeviceId = deviceId;
              if (
                deviceId !== localDeviceId &&
                hub &&
                !hub.online(deviceId) &&
                !wsReg.allowOfflineDevice
              ) {
                closeSocket(4001, 'device offline', true);
              }
            },
          };
          try {
            const pending = wsReg.handler(conn);
            if (pending && typeof (pending as Promise<void>).catch === 'function') {
              void (pending as Promise<void>).catch((err) => {
                req.log.warn(
                  {
                    plugin: wsReg.pluginId,
                    error: err instanceof Error ? err.message : String(err),
                  },
                  'pier.plugin.ws_handler_failed',
                );
                closeSocket(1011, 'handler error', false);
              });
            }
          } catch (err) {
            req.log.warn(
              {
                plugin: wsReg.pluginId,
                error: err instanceof Error ? err.message : String(err),
              },
              'pier.plugin.ws_handler_failed',
            );
            closeSocket(1011, 'handler error', false);
          }
        });
      }
    },
    { prefix: '/api' },
  );
  if (webRoot) {
    if (!existsSync(join(webRoot, 'index.html')))
      throw new Error('缺少 Web 构建产物，请先运行 pnpm build');
    app.register(serveStatic, { root: webRoot });
  }
  app.addHook('onClose', async () => {
    try {
      for (const stop of [...watchEventUnsubscribes]) stop();
      unsubscribeStoreJoin?.();
      workspaceChangeListeners.clear();
      unsubscribeDeviceDisconnect?.();
      for (const entry of [...activePluginWsConnections]) {
        entry.revoke(1001, 'server stopping');
      }
      activePluginWsConnections.clear();
      pluginStreamTickets.clear();
      await registry.close(app);
      await node?.close();
      await localNodeRuntime.close();
      await observer.close();
      await service.close();
      await hub?.close();
      await providerStore.close();
    } finally {
      unsubscribeOnEvent?.();
      unsubscribeBusEvents();
      unsubscribeBusDirectory?.();
      unsubscribeBusDeviceStatus?.();
      for (const unsubscribe of nativeDiagnostics) unsubscribe();
      if (ownsEventBus) await eventBus.close();
      if (ownsEvents) await events.close();
      if (storage) {
        await storage.close();
      } else {
        await journal.close();
        await hub?.store.close();
      }
    }
  });
  return app;
}
