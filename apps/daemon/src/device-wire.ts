import {
  activityTransientNoticeKinds,
  agentIdPattern,
  applyActivityTransientNotice,
  localSessionIdPattern,
  MAX_TURN_FAILURE_LINKS,
  sourceIdPattern,
  pierMcpAccessModes,
  PierError,
  historyLimits,
  hasUnsafeControlChars,
  isValidNativeGroupId,
  nativeIdPattern,
  NATIVE_GROUPS_MAX,
  NATIVE_GROUP_ID_MAX_LENGTH,
  NATIVE_GROUP_NAME_MAX_LENGTH,
  normalizeNativeGroups,
  sanitizeTurnFailure,
  sessionNativeGroupKinds,
  sessionVisibilities,
  TRANSIENT_NOTICE_MAX_ATTEMPT,
  TRANSIENT_NOTICE_MAX_MESSAGE_CHARS,
  turnFailureKinds,
  turnFailureLinkSchema,
  WAIT_ITEMS_MAX,
  WAIT_LABEL_MAX_LENGTH,
  normalizeWaiting,
  type Activity,
  type ActivityTransientNotice,
  type ActivityWaitItem,
  type SessionNativeGroup,
  type SessionTurnFailure,
} from '@ai-pier/core';
import {
  pluginIdPattern,
  pluginMethodNamePattern,
  pluginStreamTypePattern,
} from '@ai-pier/core/plugin';
import { z } from 'zod';
import { disallowedToolsSchema, imagesSchema, settingsSchema } from './reply-schemas.ts';

export { disallowedToolsSchema, imagesSchema, settingsSchema };

export { maxDeviceFrame } from './device-chunking.ts';
export { connection, fromRpc, rpcError, rpcFailure } from './device-rpc.ts';
export { maintenanceKindSchema, maintenanceSchema, stripMaintenanceKind } from './upgrade-state.ts';
export const uuid = z.string().uuid();
export const localSessionId = z.string().regex(localSessionIdPattern).max(146);
export const requestId = uuid;
export const maxPermissionModeSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => value.trim().length > 0);
export const isolationInputSchema = z
  .strictObject({
    visibility: z.enum(sessionVisibilities).optional(),
    ephemeral: z.boolean().optional(),
    delegatedOwnerId: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value.trim().length > 0)
      .optional(),
  })
  .optional();
export const pierCreationSource = z.strictObject({
  agent: z.string().regex(agentIdPattern),
  source: z.string().regex(sourceIdPattern),
  label: z.string().min(1).max(80).optional(),
});
export const runtimeBoundCwdsSchema = z.record(
  z.string().regex(agentIdPattern),
  z.string().min(1).max(4096),
);
export const devicePluginDescriptorSchema = z
  .object({
    id: z.string().regex(pluginIdPattern),
    version: z.string().min(1).max(64),
    methods: z.array(z.string().regex(pluginMethodNamePattern)).max(128).optional(),
    streams: z.array(z.string().regex(pluginStreamTypePattern)).max(64).optional(),
  })
  .strict();
export const deviceCapabilitiesSchema = z
  .object({
    chunkedRpc: z.boolean().optional(),
    sendPermissionPolicy: z.boolean().optional(),
    sendDeliveryIdentity: z.boolean().optional(),
    modelCatalogRefresh: z.boolean().optional(),
    pluginCall: z.boolean().optional(),
    quotaRequestTimeout: z.boolean().optional(),
    deviceStream: z.boolean().optional(),
    autoUpdateRpc: z.boolean().optional(),
    sessionUpsert: z.boolean().optional(),
    runtimeBoundCwdsRpc: z.boolean().optional(),
    sessionAttachments: z.boolean().optional(),
  })
  .passthrough();
export const pluginCallSchema = z
  .object({
    pluginId: z.string().regex(pluginIdPattern),
    callerPluginId: z.string().regex(pluginIdPattern),
    method: z.string().regex(pluginMethodNamePattern),
    params: z.unknown().optional(),
  })
  .strict();
export const pluginOpenStreamSchema = z
  .object({
    streamId: uuid,
    ticket: z.string().min(16).max(256),
    pluginId: z.string().regex(pluginIdPattern),
    callerPluginId: z.string().regex(pluginIdPattern),
    streamType: z.string().regex(pluginStreamTypePattern),
    params: z.record(z.string(), z.unknown()).optional(),
    maxBufferedBytes: z
      .number()
      .int()
      .min(4096)
      .max(8 * 1024 * 1024)
      .optional(),
    idleTimeoutMs: z.number().int().min(0).max(86_400_000).optional(),
  })
  .strict();
export const toolBodies = z.literal('on-demand');
export const toolBodyRef = z.object({
  turnId: z.string().min(1).max(256),
  itemId: z.string().min(1).max(256),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export const toolBodySchema = z.object({
  command: z.object({ text: z.string(), title: z.string().optional() }).optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  changes: z
    .array(
      z.object({
        path: z.string(),
        kind: z.string().optional(),
        movePath: z.string().optional(),
        diff: z.string().optional(),
        before: z.string().optional(),
        after: z.string().optional(),
      }),
    )
    .optional(),
});
export const historyTurns = z.number().int().min(1).max(historyLimits.maxTurns);
export const historyCursor = z.string().min(1).max(historyLimits.cursorLength);
export const historyAroundTurn = z.string().min(1).max(256);
export const historyMetadata = z.object({
  before: historyCursor.optional(),
  after: historyCursor.optional(),
});
export const sessionPromptEntrySchema = z.object({
  id: z.string().min(1).max(256),
  turnId: z.string().min(1).max(256).optional(),
  seq: z.number().int().positive(),
  at: z.string().max(100).optional(),
  preview: z.string().max(512),
  imageCount: z.number().int().nonnegative(),
  isSynthetic: z.boolean(),
});
export const sessionPromptsSchema = z.object({
  sessionId: localSessionId,
  total: z.number().int().nonnegative(),
  humanCount: z.number().int().nonnegative(),
  syntheticCount: z.number().int().nonnegative(),
  prompts: z.array(sessionPromptEntrySchema).max(50000),
  truncated: z.boolean().optional(),
});
export const latestPlanSchema = z.object({
  messageId: z.string().min(1),
  exchangeId: z.string().min(1),
  turnId: z.string().optional(),
  text: z.string(),
  steps: z.array(z.object({ text: z.string(), status: z.string() })).min(1),
});
const focusSchema = z.object({ text: z.string().min(1), since: z.string().optional() });
const waitItemSchema = z.object({
  kind: z.enum(['subagent', 'task', 'timer', 'thread']),
  label: z.string().max(WAIT_LABEL_MAX_LENGTH).optional(),
  count: z.number().int().positive().max(10000).optional(),
  since: z.string().max(100).optional(),
  id: z.string().max(256).optional(),
});
const transientNoticeSchema = z.object({
  kind: z.enum(activityTransientNoticeKinds),
  message: z.string().min(1).max(TRANSIENT_NOTICE_MAX_MESSAGE_CHARS),
  attempt: z.number().int().positive().max(TRANSIENT_NOTICE_MAX_ATTEMPT).optional(),
  at: z.string().max(100).optional(),
});
const activityBaseSchema = z.object({
  state: z.enum([
    'running',
    'waiting-approval',
    'waiting-input',
    'idle',
    'failed',
    'interrupted',
    'unknown',
  ]),
  since: z.string().optional(),
  focus: focusSchema.optional(),
  activeTool: z.string().max(64).optional(),
  waiting: z.array(waitItemSchema).max(WAIT_ITEMS_MAX).optional(),
  transientNotice: transientNoticeSchema.optional(),
});
const activitySchema = activityBaseSchema.transform((value) => applyActivityTransientNotice(value));
export const historyPageSchema = z.object({
  latestPlan: latestPlanSchema.optional(),
  sessionId: localSessionId,
  messages: z.array(z.unknown()).max(200000),
  turns: z.array(z.unknown()).max(historyLimits.maxTurns).optional(),
  history: historyMetadata.optional(),
});
// A policy-aware Hub sends the original settings separately from its
// inherited mode. Only the Node journal knows whether this RPC delivered.
export const sendPolicySchema = z.strictObject({
  inheritedPermissionMode: settingsSchema.shape.permissionMode,
});
const nativeGroupSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(NATIVE_GROUP_ID_MAX_LENGTH)
    .refine(isValidNativeGroupId, 'Invalid native group id'),
  name: z
    .string()
    .min(1)
    .max(NATIVE_GROUP_NAME_MAX_LENGTH)
    .refine(
      (value) => value.trim().length > 0 && !hasUnsafeControlChars(value),
      'Invalid native group name',
    ),
  kind: z.enum(sessionNativeGroupKinds),
});
export const wireTurnFailureSchema = z
  .object({
    kind: z.enum(turnFailureKinds),
    code: z.string().max(128).optional(),
    detail: z.string().max(512),
    links: z.array(turnFailureLinkSchema).max(MAX_TURN_FAILURE_LINKS).optional(),
    resetsAt: z.string().max(100).optional(),
    retryable: z.boolean(),
    observedAt: z.string().max(100).optional(),
    agent: z.string().regex(agentIdPattern).optional(),
    providerId: z.string().max(128).optional(),
  })
  .transform((value): SessionTurnFailure => sanitizeTurnFailure(value));

export const sessionSchema = z
  .object({
    id: localSessionId,
    nativeId: z.string().regex(nativeIdPattern),
    agent: z.string().regex(agentIdPattern),
    pierMcp: z.enum(pierMcpAccessModes).optional(),
    agentLabel: z.string().min(1).max(80).optional(),
    title: z.string().max(10000),
    cwd: z.string().max(4096),
    updatedAt: z.string().max(100),
    nativeGroups: z.array(nativeGroupSchema).max(NATIVE_GROUPS_MAX).optional(),
    visibility: z.enum(sessionVisibilities).optional(),
    ephemeral: z.boolean().optional(),
    lastFailure: wireTurnFailureSchema.optional(),
    activity: activityBaseSchema
      .passthrough()
      .transform((value) => applyActivityTransientNotice(value)),
  })
  .passthrough();
export const listSchema = z
  .object({
    sessions: z.array(sessionSchema).max(50000),
    issues: z
      .array(
        z.object({
          agent: z.string().regex(agentIdPattern),
          code: z.string(),
          message: z.string(),
          severity: z.enum(['error', 'warning']).optional(),
        }),
      )
      .max(100),
  })
  .passthrough();
export const eventBaselineSchema = z
  .object({
    epoch: uuid,
    cursor: z.number().int().positive().safe(),
  })
  .strict();
export const catalogUpdateSchema = listSchema.extend({
  eventBaseline: eventBaselineSchema.optional(),
});
export const sessionUpsertSchema = z
  .object({
    session: sessionSchema,
  })
  .strict();
export const liveSchema = z.object({
  sessionId: localSessionId,
  version: z.object({ epoch: uuid, sequence: z.number().int().nonnegative().safe() }),
  messages: z
    .array(
      z.object({
        id: z.string().min(1).max(512),
        turnId: z.string().min(1).max(256),
        anchor: z.enum(['turn', 'submission']),
        inputId: z.string().min(1).max(256).optional(),
        sourceMessageId: z.string().max(256).optional(),
        text: z.string().max(4_000_000),
        at: z.string().max(100),
        phase: z.enum(['commentary', 'final_answer']).optional(),
        provisionalFrom: z.literal('mid-message').optional(),
        streamInterrupted: z.literal(true).optional(),
      }),
    )
    .max(4096),
});
const activityState = z.enum([
  'running',
  'waiting-approval',
  'waiting-input',
  'idle',
  'failed',
  'interrupted',
  'unknown',
]);
const eventType = z.enum([
  'turn.started',
  'turn.completed',
  'turn.failed',
  'turn.interrupted',
  'item.started',
  'item.completed',
  'turn.preparing',
  'turn.waiting',
  'session.discovered',
  'session.updated',
  'session.capabilities',
  'session.activity',
  'session.failed',
  'session.removed',
  'transcript.changed',
  'message.added',
  'message.started',
  'message.delta',
  'message.progress',
  'message.completed',
  'message.failed',
  'message.updated',
  'message.removed',
  'approval.requested',
  'approval.updated',
  'approval.resolved',
  'tool.started',
  'context.compacted',
  'tool.completed',
  'tool.failed',
  'tool.interrupted',
  'tool.updated',
]);
export const eventBatchSchema = z
  .object({
    epoch: uuid,
    rows: z
      .array(
        z.object({
          cwd: z.string().max(4096),
          event: z.object({
            cursor: z.number().int().nonnegative().safe(),
            sessionId: localSessionId,
            agent: z.string().regex(agentIdPattern),
            observedAt: z.string().max(100),
            type: eventType,
            source: z.enum(['snapshot', 'native']),
            eventId: z.string().max(256).optional(),
            turnId: z.string().max(256).optional(),
            itemId: z.string().max(256).optional(),
            requestId: z.string().min(1).max(256).optional(),
            inputId: z.string().min(1).max(256).optional(),
            messageId: z.string().max(256).optional(),
            sourceMessageId: z.string().max(256).optional(),
            nativeType: z.string().max(128).optional(),
            activity: activitySchema.optional(),
            previousState: activityState.optional(),
            lastFailure: wireTurnFailureSchema.optional(),
            payload: z
              .record(z.string(), z.unknown())
              .superRefine((payload, ctx) => {
                if (!('lastFailure' in payload) || payload.lastFailure === undefined) return;
                const checked = wireTurnFailureSchema.safeParse(payload.lastFailure);
                if (!checked.success) {
                  for (const issue of checked.error.issues) {
                    ctx.addIssue({ ...issue, path: ['lastFailure', ...issue.path] });
                  }
                }
              })
              .transform((payload) => {
                if (!('lastFailure' in payload) || payload.lastFailure === undefined) {
                  return payload;
                }
                const checked = wireTurnFailureSchema.safeParse(payload.lastFailure);
                return checked.success ? { ...payload, lastFailure: checked.data } : payload;
              })
              .optional(),
            tool: z
              .object({
                name: z.string().max(512),
                callId: z.string().max(512).optional(),
                status: z.enum(['running', 'completed', 'failed', 'interrupted', 'unknown']),
              })
              .optional(),
          }),
        }),
      )
      .max(128),
  })
  .strict();

/**
 * Project an activity fact through the core waiting & transient-notice normalizers
 * before it crosses the device wire. This is the producer-side enforcement of
 * `waitItemSchema` and `transientNoticeSchema`: oversized labels/messages are clamped,
 * secrets are redacted, and non-running transient notices are stripped so one invalid
 * field cannot make the hub reject a whole list/event batch and close the link with 1008.
 */
export function normalizeWireActivity<
  A extends
    | {
        state: Activity['state'];
        waiting?: readonly ActivityWaitItem[] | null;
        transientNotice?: ActivityTransientNotice;
      }
    | undefined,
>(activity: A): A {
  if (!activity) return activity;
  return applyActivityTransientNotice({
    ...activity,
    waiting: normalizeWaiting(activity.waiting),
  }) as A;
}

export function normalizeWireNativeGroups(
  groups: readonly SessionNativeGroup[] | null | undefined,
): readonly SessionNativeGroup[] | undefined {
  return normalizeNativeGroups(groups);
}

export { hubOrigin, hubUrl, hubWsUrl } from './hub-origin.ts';
