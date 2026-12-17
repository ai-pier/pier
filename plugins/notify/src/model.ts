import { z } from 'zod';
import type { Decision, PendingQuestion } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';

export const notifyCategories = ['approval', 'question', 'escalation', 'long_turn'] as const;
export type NotifyCategory = (typeof notifyCategories)[number];

export const DEFAULT_LONG_TURN_THRESHOLD_MS = 120_000;
export const MIN_LONG_TURN_THRESHOLD_MS = 10_000;
export const MAX_LONG_TURN_THRESHOLD_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_PRESENCE_TTL_MS = 45_000;
export const DEFAULT_PAIR_CODE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_ACTION_TTL_MS = 24 * 60 * 60 * 1000;

export interface NotifyPreferences {
  enabled: boolean;
  categories: {
    approval: boolean;
    question: boolean;
    escalation: boolean;
    long_turn: boolean;
  };
  longTurnThresholdMs: number;
  channels: {
    webPush: boolean;
    feishu: boolean;
  };
}

export function defaultNotifyPreferences(
  longTurnThresholdMs = DEFAULT_LONG_TURN_THRESHOLD_MS,
): NotifyPreferences {
  return {
    enabled: true,
    categories: {
      approval: true,
      question: true,
      escalation: true,
      long_turn: true,
    },
    longTurnThresholdMs,
    channels: {
      webPush: true,
      feishu: true,
    },
  };
}

export const notifyPreferencesPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
  categories: z
    .strictObject({
      approval: z.boolean().optional(),
      question: z.boolean().optional(),
      escalation: z.boolean().optional(),
      long_turn: z.boolean().optional(),
    })
    .optional(),
  longTurnThresholdMs: z
    .number()
    .int()
    .min(MIN_LONG_TURN_THRESHOLD_MS)
    .max(MAX_LONG_TURN_THRESHOLD_MS)
    .optional(),
  channels: z
    .strictObject({
      webPush: z.boolean().optional(),
      feishu: z.boolean().optional(),
    })
    .optional(),
});

export interface NotifyPreferencesPatch {
  enabled?: boolean;
  categories?: {
    approval?: boolean;
    question?: boolean;
    escalation?: boolean;
    long_turn?: boolean;
  };
  longTurnThresholdMs?: number;
  channels?: {
    webPush?: boolean;
    feishu?: boolean;
  };
}

export const webPushSubscriptionInputSchema = z.strictObject({
  endpoint: z.string().min(1).max(2048),
  keys: z.strictObject({
    p256dh: z.string().min(16).max(512),
    auth: z.string().min(8).max(256),
  }),
  userAgent: z.string().max(256).optional(),
});

export interface WebPushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  userAgent?: string;
}

export interface WebPushSubscriptionPublic {
  id: string;
  endpointHost: string;
  endpointPreview: string;
  endpointFingerprint: string;
  userAgent?: string;
  active: boolean;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export const feishuDomainValues = ['feishu', 'lark'] as const;
export type FeishuDomain = (typeof feishuDomainValues)[number];

export const feishuDispatchTargetSchema = z
  .discriminatedUnion('mode', [
    z.strictObject({
      mode: z.literal('session'),
      deviceId: z.string().min(1).max(128),
      agent: z.string().min(1).max(64),
      cwd: z.string().min(1).max(4096),
      pierMcp: z.enum(['read', 'read-write']).optional(),
    }),
    z.strictObject({
      mode: z.literal('matter'),
      matterId: z.string().min(1).max(128),
      supervisorSessionId: z.string().min(1).max(200).optional(),
      deviceId: z.string().min(1).max(128).optional(),
      agent: z.string().min(1).max(64).optional(),
      cwd: z.string().min(1).max(4096).optional(),
      pierMcp: z.enum(['read', 'read-write']).optional(),
    }),
  ])
  .superRefine((target, ctx) => {
    if (target.mode === 'matter' && !target.supervisorSessionId?.trim()) {
      if (!target.agent?.trim()) {
        ctx.addIssue({
          code: 'custom',
          path: ['agent'],
          message: '未指定主控会话时，默认事项派单必须提供目标引擎（agent）。',
        });
      }
      if (!target.cwd?.trim()) {
        ctx.addIssue({
          code: 'custom',
          path: ['cwd'],
          message: '未指定主控会话时，默认事项派单必须提供工作目录（cwd）。',
        });
      }
    }
  });

export type FeishuDispatchTarget =
  | {
      mode: 'session';
      deviceId: string;
      agent: string;
      cwd: string;
      pierMcp?: 'read' | 'read-write';
    }
  | {
      mode: 'matter';
      matterId: string;
      supervisorSessionId?: string;
      deviceId?: string;
      agent?: string;
      cwd?: string;
      pierMcp?: 'read' | 'read-write';
    };

export const feishuConfigPatchSchema = z.strictObject({
  appId: z.string().min(1).max(128).optional(),
  appSecret: z.string().min(1).max(512).optional(),
  domain: z.enum(feishuDomainValues).optional(),
  defaultTarget: feishuDispatchTargetSchema.nullable().optional(),
});

export interface FeishuConfigPatch {
  appId?: string;
  appSecret?: string;
  domain?: FeishuDomain;
  defaultTarget?: FeishuDispatchTarget | null;
}

export interface FeishuBindingPublic {
  bound: boolean;
  rebindRequired?: boolean;
  appId?: string;
  tenantKey?: string;
  openIdMasked?: string;
  defaultTarget?: FeishuDispatchTarget;
  updatedAt?: string;
}

export interface FeishuAppConfigPublic {
  configured: boolean;
  appId?: string;
  hasSecret: boolean;
  secretSource: 'env' | 'file' | 'options' | 'none';
  domain: FeishuDomain;
  connected: boolean;
  lastError?: string;
}

export const presenceInputSchema = z.strictObject({
  tabId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(200).nullable(),
  active: z.boolean(),
});

export interface PresenceInput {
  tabId: string;
  sessionId: string | null;
  active: boolean;
}

export const testNotificationInputSchema = z.strictObject({
  channel: z.enum(['all', 'web-push', 'feishu']).optional(),
  sessionId: z.string().min(1).max(200).optional(),
});

export interface TestNotificationInput {
  channel?: 'all' | 'web-push' | 'feishu';
  sessionId?: string;
}

export interface NotifyStatusSnapshot {
  workspaceRole: 'hub' | 'node';
  activeOnThisHost: boolean;
  preferences: NotifyPreferences;
  webPush: {
    vapidReady: boolean;
    activeSubscriptions: number;
    totalSubscriptions: number;
  };
  feishu: FeishuAppConfigPublic & {
    binding: FeishuBindingPublic;
  };
  recentDeliveries: {
    sent: number;
    failed: number;
    suppressed: number;
  };
}

export interface NotifyApprovalDetail {
  sessionId: string;
  key: string;
  title: string;
  description: string;
  choices: Decision[];
}

export interface NotifyQuestionDetail {
  sessionId: string;
  pending: PendingQuestion;
}

export interface NotifyEscalationDetail {
  matterId: string;
  matterTitle?: string;
  delegationId: string;
  supervisorSessionId: string;
  childSessionId: string;
  escalationRevision: number;
  goal: string;
  reason: string;
  options: string[];
}

export interface NotifyLongTurnDetail {
  sessionId: string;
  turnId: string;
  status: 'completed' | 'failed';
  durationMs: number;
}

export interface NotifyEventPayload {
  principalId: string;
  subject: PluginSubject;
  category: NotifyCategory;
  dedupeKey: string;
  sessionId: string;
  title: string;
  summary: string;
  deviceName?: string;
  approval?: NotifyApprovalDetail;
  question?: NotifyQuestionDetail;
  escalation?: NotifyEscalationDetail;
  longTurn?: NotifyLongTurnDetail;
}

/**
 * Normalize a captured workspace subject for durable storage and background execution
 * (`requestAs` / Feishu card actions & inbound messages).
 * Only the standalone built-in local owner (`id === 'admin' && role === 'admin' && metadata === undefined`)
 * retains `role: 'admin'`; all external/SSO principals (including external SSO admins) are narrowed
 * to `role: 'user'` so background operations strictly obey per-user ACLs.
 */
export function isStandaloneLocalAdminSubject(subject: PluginSubject): boolean {
  return subject.id === 'admin' && subject.role === 'admin' && subject.metadata === undefined;
}

export function normalizeBackgroundSubject(subject: PluginSubject): PluginSubject {
  const isStandaloneLocalAdmin = isStandaloneLocalAdminSubject(subject);
  return {
    id: subject.id,
    role: isStandaloneLocalAdmin ? 'admin' : 'user',
    ...(subject.metadata !== undefined && { metadata: structuredClone(subject.metadata) }),
  };
}

/**
 * Durable owner key for notification storage, presence, subscriptions, bindings, and dedupe.
 * Separates the standalone built-in local owner (`local:admin`) from external/user principals
 * (`user:<id>`), even when an external user has `id === 'admin'`.
 */
export function notifyPrincipalKey(subject: PluginSubject): string {
  const normalized = normalizeBackgroundSubject(subject);
  return isStandaloneLocalAdminSubject(normalized) ? 'local:admin' : `user:${normalized.id}`;
}

export function maskSecretIdentifier(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed.length <= 6) return '***';
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-4)}`;
}

export function mergeNotifyPreferences(
  base: NotifyPreferences,
  patch: NotifyPreferencesPatch,
): NotifyPreferences {
  return {
    enabled: patch.enabled ?? base.enabled,
    categories: {
      approval: patch.categories?.approval ?? base.categories.approval,
      question: patch.categories?.question ?? base.categories.question,
      escalation: patch.categories?.escalation ?? base.categories.escalation,
      long_turn: patch.categories?.long_turn ?? base.categories.long_turn,
    },
    longTurnThresholdMs: patch.longTurnThresholdMs ?? base.longTurnThresholdMs,
    channels: {
      webPush: patch.channels?.webPush ?? base.channels.webPush,
      feishu: patch.channels?.feishu ?? base.channels.feishu,
    },
  };
}
