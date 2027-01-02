import { z } from 'zod';
import {
  agentIdPattern,
  providerIdPattern,
  replyImageLimits,
  type ReplyImage,
} from '@ai-pier/core';

export const captainScopeSchema = z.strictObject({
  kind: z.enum(['all', 'groups']),
  groupIds: z.array(z.string().min(1).max(128)).max(200).optional(),
  includeDescendants: z.boolean().default(true),
  excludeGroupIds: z.array(z.string().min(1).max(128)).max(200).default([]),
  isolatedGroupIds: z.array(z.string().min(1).max(128)).max(200).default([]),
  watchStandaloneSessions: z.boolean().optional(),
  excludeSessionIds: z.array(z.string().min(1).max(200)).max(200).optional(),
});

export const captainCandidatesInputSchema = z.strictObject({
  query: z.string().max(256).optional(),
});

export const captainRouteInputSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('dispatch_existing'),
    itemKey: z.string().min(1).max(64),
    matterId: z.string().min(1).max(128),
    intent: z.string().min(1).max(4000),
  }),
  z.strictObject({
    action: z.literal('create_matter'),
    itemKey: z.string().min(1).max(64),
    title: z.string().min(1).max(120),
    intent: z.string().min(1).max(4000),
  }),
  z.strictObject({
    action: z.literal('ask_user'),
    itemKey: z.string().min(1).max(64),
    intent: z.string().min(1).max(4000),
    matterIds: z.array(z.string().min(1).max(128)).min(1).max(5),
    reason: z.enum(['ambiguous', 'duplicate_in_progress']),
  }),
]);

export const captainInboxStateSchema = z.enum([
  'open',
  'delegated',
  'replied',
  'snoozed',
  'dismissed',
  'archived',
  'resolved_externally',
  'superseded',
]);

export const captainInboxListInputSchema = z.strictObject({
  itemId: z.string().min(1).max(128).optional(),
  state: captainInboxStateSchema.optional(),
  states: z.array(captainInboxStateSchema).min(1).max(8).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const captainInboxResolveInputSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('dismiss'),
    itemId: z.string().min(1).max(128),
    expectedVersion: z.number().int().min(1).optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  }),
  z.strictObject({
    action: z.literal('archive_progress'),
    itemId: z.string().min(1).max(128),
    expectedVersion: z.number().int().min(1).optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    learnScope: z.enum(['none', 'matter', 'category']).default('none'),
    note: z.string().trim().min(1).max(500).optional(),
  }),
  z.strictObject({
    action: z.literal('reply'),
    itemId: z.string().min(1).max(128),
    expectedVersion: z.number().int().min(1).optional(),
    replyText: z.string().trim().min(1).max(16_000),
    authorizationBasis: z.string().trim().min(1).max(500),
    requestId: z.string().uuid().optional(),
  }),
  z.strictObject({
    action: z.literal('reopen'),
    itemId: z.string().min(1).max(128),
    expectedVersion: z.number().int().min(1).optional(),
    note: z.string().trim().min(1).max(500).optional(),
    question: z.string().trim().min(1).max(400).optional(),
  }),
]);

export type CaptainCandidatesInput = z.infer<typeof captainCandidatesInputSchema>;
export type CaptainRouteInput = z.infer<typeof captainRouteInputSchema>;
export type CaptainInboxListInput = z.infer<typeof captainInboxListInputSchema>;
export type CaptainInboxResolveInput = z.infer<typeof captainInboxResolveInputSchema>;

export const captainIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export const startCaptainBodySchema = z.strictObject({
  id: z.string().regex(captainIdPattern).optional(),
  name: z.string().min(1).max(80).optional(),
  agent: z.string().regex(agentIdPattern).optional(),
  provider: z.string().regex(providerIdPattern).optional(),
  model: z.string().min(1).max(128).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  prompt: z.string().max(16_000).optional(),
  requestId: z.string().uuid().optional(),
  scope: captainScopeSchema.optional(),
});

const replyImageSchema = z.strictObject({
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  data: z
    .string()
    .min(4)
    .max(Math.ceil(replyImageLimits.bytesPerImage / 3) * 4),
});

export const sendCaptainMessageBodySchema = z
  .strictObject({
    text: z.string().max(16_000).optional(),
    // Bound the array before parsing items. The session route validates and decodes the bytes.
    images: z
      .custom<readonly ReplyImage[]>((images) => {
        if (!Array.isArray(images) || images.length > replyImageLimits.count) return false;
        return images.every((image) => replyImageSchema.safeParse(image).success);
      })
      .optional(),
    requestId: z.string().uuid().optional(),
  })
  .refine(({ text, images }) => Boolean(text?.trim() || images?.length));

export type SendCaptainMessageInput = z.infer<typeof sendCaptainMessageBodySchema>;

export const updateCaptainBodySchema = z.strictObject({
  name: z.string().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  scope: captainScopeSchema.optional(),
  setAsDefault: z.boolean().optional(),
});

export const resolveChoiceBodySchema = z.strictObject({
  optionId: z.string().min(1).max(128),
  expectedVersion: z.number().int().min(1),
});

export const replyInboxBodySchema = z.strictObject({
  text: z.string().min(1).max(16_000),
  expectedVersion: z.number().int().min(1),
  requestId: z.string().uuid().optional(),
});

export const snoozeInboxBodySchema = z.strictObject({
  until: z.string().min(1).max(64).optional(),
  durationMinutes: z.number().int().min(1).max(10_080).optional(),
  expectedVersion: z.number().int().min(1),
});

export const dismissInboxBodySchema = z.strictObject({
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
});

export const decideInboxBodySchema = z
  .strictObject({
    optionId: z.string().min(1).max(128).optional(),
    replyText: z.string().min(1).max(16_000).optional(),
    delegateToCaptain: z.boolean().optional(),
    expectedVersion: z.number().int().min(1).optional(),
    requestId: z.string().uuid().optional(),
  })
  .refine(
    (data) =>
      Boolean(data.optionId?.trim()) ||
      Boolean(data.replyText?.trim()) ||
      data.delegateToCaptain === true,
    { message: 'At least one of optionId, replyText, or delegateToCaptain is required.' },
  );

export const learnProgressBodySchema = z.strictObject({
  scope: z.enum(['matter', 'global']).default('matter'),
  note: z.string().max(500).optional(),
  expectedVersion: z.number().int().min(1).optional(),
});

export const muteOrIsolateBodySchema = z.strictObject({
  matterId: z.string().min(1).max(128),
  mode: z.enum(['mute', 'unmute', 'isolate', 'unisolate']),
});

export const upsertPolicyBodySchema = z.strictObject({
  value: z.string().max(8000),
});
