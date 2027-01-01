import { replyImageSchema } from '../reply-images.ts';
import {
  disallowedToolNamePattern,
  disallowedToolsLimits,
  historyLimits,
  peerMessageReplyModes,
  peerSessionIdPattern,
  agentIdPattern,
  pierMcpAccessModes,
  providerIdPattern,
  providerRemoteCompactionModes,
  providerWireApis,
  serviceTierIdPattern,
  trustDomains,
  sessionMentionLimits,
  sessionMentionModes,
  sessionVisibilities,
  sessionWaitTargets,
  shareIdPattern,
  shareModes,
} from '@ai-pier/core';
import { accessLinkPattern } from '../journal.ts';
export const params = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', maxLength: 200 } },
};
export const historyTurnCounts = {
  enum: Array.from({ length: historyLimits.maxTurns }, (_, i) => String(i + 1)),
};
export const toolBodyMode = { enum: ['on-demand'] };
export const replySettingsSchema = {
  type: 'object',
  anyOf: [
    { required: ['model'] },
    { required: ['effort'] },
    { required: ['serviceTier'] },
    { required: ['permissionMode'] },
    { required: ['provider'] },
    { required: ['disallowedTools'] },
  ],
  additionalProperties: false,
  properties: {
    model: { type: 'string', maxLength: 128, pattern: '\\S' },
    effort: { type: 'string', maxLength: 32, pattern: '\\S' },
    serviceTier: { type: 'string', maxLength: 32, pattern: serviceTierIdPattern.source },
    permissionMode: { type: 'string', maxLength: 64, pattern: '\\S' },
    provider: { type: 'string', pattern: providerIdPattern.source },
    disallowedTools: {
      type: 'array',
      maxItems: disallowedToolsLimits.maxItems,
      items: {
        type: 'string',
        minLength: 1,
        maxLength: disallowedToolsLimits.maxLength,
        pattern: disallowedToolNamePattern.source,
      },
    },
  },
};
export const sessionMentionsSchema = {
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
      deviceName: { type: 'string', maxLength: sessionMentionLimits.deviceNameChars },
      cwd: { type: 'string', maxLength: sessionMentionLimits.cwdChars },
      mode: { enum: [...sessionMentionModes] },
    },
  },
};
export const providerIdParams = {
  type: 'object',
  required: ['providerId'],
  properties: { providerId: { type: 'string', pattern: providerIdPattern.source } },
};
export const providerWireApiParams = {
  type: 'object',
  required: ['wireApi'],
  properties: { wireApi: { enum: [...providerWireApis] } },
};
export const setProviderDefaultSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['providerId'],
  properties: {
    providerId: {
      anyOf: [{ type: 'null' }, { type: 'string', pattern: providerIdPattern.source }],
    },
  },
};
export const upsertProviderSchema = {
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
    capabilities: {
      type: 'object',
      additionalProperties: false,
      properties: {
        remoteCompaction: { enum: [...providerRemoteCompactionModes] },
      },
    },
    trustDomain: { enum: [...trustDomains] },
  },
};
export const probeProviderDraftSchema = {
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
export const forkBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId'],
  properties: {
    text: { type: 'string', maxLength: 64000 },
    images: replyImageSchema,
    settings: replySettingsSchema,
    explicitModel: { type: 'boolean' },
    mentions: sessionMentionsSchema,
    pierMcp: { type: 'string', enum: [...pierMcpAccessModes] },
    agent: { type: 'string', pattern: agentIdPattern.source, maxLength: 64 },
    cwd: { type: 'string', minLength: 1, maxLength: 4096 },
    maxPermissionMode: {
      anyOf: [{ type: 'null' }, { type: 'string', minLength: 1, maxLength: 64, pattern: '\\S' }],
    },
    visibility: { type: 'string', enum: [...sessionVisibilities] },
    ephemeral: { type: 'boolean' },
    delegatedOwnerId: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
    requestId: { type: 'string', format: 'uuid' },
  },
};
export const passwordSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['password'],
  properties: { password: { type: 'string', minLength: 12, maxLength: 1024 } },
};
export const shareIdParams = {
  type: 'object',
  required: ['shareId'],
  properties: { shareId: { type: 'string', pattern: shareIdPattern.source } },
};
export const sessionShareParams = {
  type: 'object',
  required: ['id', 'shareId'],
  properties: {
    id: { type: 'string', maxLength: 200 },
    shareId: { type: 'string', pattern: shareIdPattern.source },
  },
};
export const sharePasswordSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['password'],
  properties: { password: { type: 'string', minLength: 6, maxLength: 1024 } },
};
export const createShareSchema = {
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
export const sessionGrantParams = {
  type: 'object',
  required: ['id', 'grantId'],
  properties: {
    id: { type: 'string', maxLength: 200 },
    grantId: { type: 'string', format: 'uuid' },
  },
};
export const sessionQueueItemParams = {
  type: 'object',
  required: ['id', 'queuedId'],
  properties: {
    id: { type: 'string', maxLength: 200 },
    queuedId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' },
  },
};
export const createGrantSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: { enum: [...shareModes] },
    ttlSeconds: { type: 'integer', minimum: 60, maximum: 2_592_000 },
    subject: { type: 'string', minLength: 1, maxLength: 256 },
  },
};
export const sessionWaitSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    until: { enum: [...sessionWaitTargets] },
    afterCursor: { type: 'integer', minimum: 0 },
    timeoutSeconds: { type: 'integer', minimum: 1, maximum: 300 },
  },
};
export const deviceEnrollBodySchema = {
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
export const nodeEnrollBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['origin', 'authToken'],
  properties: {
    origin: { type: 'string', minLength: 1, maxLength: 2048 },
    authToken: { type: 'string', minLength: 1, maxLength: 4096 },
    pin: { type: 'string', pattern: accessLinkPattern },
    name: { type: 'string', minLength: 1, maxLength: 128 },
    consoleUrl: { type: 'string', minLength: 1, maxLength: 2048 },
  },
};
export const nodePairCodeRedeemSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['origin', 'code'],
  properties: {
    origin: { type: 'string', minLength: 1, maxLength: 2048 },
    code: { type: 'string', pattern: accessLinkPattern },
    pin: { type: 'string', pattern: accessLinkPattern },
    name: { type: 'string', minLength: 1, maxLength: 128 },
    consoleUrl: { type: 'string', minLength: 1, maxLength: 2048 },
  },
};
export const batchSessionStatusSchema = {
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
// Transport bound only; the authoritative 160-char rule lives in
// normalizeSessionTitleInput and is shared by rename and create.
export const sessionTitleSchema = { type: 'string', maxLength: 2000 };
export const patchSessionSchema = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['title'],
      properties: {
        title: { anyOf: [{ type: 'null' }, sessionTitleSchema] },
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
export const messageBody = {
  type: 'object',
  required: ['text', 'requestId'],
  additionalProperties: false,
  properties: {
    actor: { type: 'string', enum: ['agent'] },
    fromSessionId: { type: 'string', pattern: peerSessionIdPattern.source, maxLength: 200 },
    replyMode: {
      type: 'string',
      enum: [...peerMessageReplyModes],
      description: 'With a sender, defaults to caller-waits. Use none for acknowledgements.',
    },
    text: { type: 'string', maxLength: 64000 },
    images: replyImageSchema,
    settings: replySettingsSchema,
    delivery: {
      type: 'object',
      additionalProperties: false,
      required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['steer', 'queue'] },
        turnId: { type: 'string', minLength: 1, maxLength: 256 },
      },
    },
    queueIfBusy: { type: 'boolean' },
    sendNowIfBusy: { type: 'boolean' },
    skipGroupActiveCheck: { type: 'boolean' },
    mentions: sessionMentionsSchema,
    requestId: { type: 'string', format: 'uuid' },
  },
};
