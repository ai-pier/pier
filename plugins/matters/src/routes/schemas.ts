import { matterDefaultPermissionModes, matterLimits, type MatterContextFilter } from '../model.ts';
import { contextPacksJsonSchema } from '../context-pack.ts';
import { stallWatchdogLimits } from '../stall-watchdog.ts';

export const uuidParam = { type: 'string', minLength: 1, maxLength: 128 };
export const sessionIdParam = { type: 'string', minLength: 1, maxLength: 200 };

export type RosterQuery = {
  sessionId?: string;
  query?: string;
  onlyActive?: string;
  includeDescendants?: string;
};
export const flag = { type: 'string', enum: ['0', '1', 'true', 'false'] };
export const rosterQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: sessionIdParam,
    query: { type: 'string', maxLength: 512 },
    onlyActive: flag,
    includeDescendants: flag,
  },
};
export function rosterFilters(input: RosterQuery): MatterContextFilter {
  const query = input.query?.trim();
  return {
    ...(query && { query }),
    ...(['1', 'true'].includes(input.onlyActive ?? '') && { onlyActive: true }),
    ...(['1', 'true'].includes(input.includeDescendants ?? '') && { includeDescendants: true }),
  };
}

export const createMatterProperties = {
  title: { type: 'string', minLength: 1, maxLength: matterLimits.titleChars },
  parentId: { anyOf: [{ type: 'null' }, uuidParam] },
  summary: { type: 'string', maxLength: matterLimits.summaryChars },
  ownerId: { type: 'string', minLength: 1, maxLength: 256 },
  scopeKey: { type: 'string', minLength: 1, maxLength: 128 },
  policy: {
    type: 'object',
    additionalProperties: false,
    properties: {
      defaultMaxAutoRounds: {
        type: 'integer',
        minimum: 0,
        maximum: matterLimits.maxAutoRounds,
      },
      autoWakeSupervisors: { type: 'boolean' },
      defaultPermissionMode: {
        anyOf: [{ type: 'null' }, { type: 'string', enum: [...matterDefaultPermissionModes] }],
      },
      callbackBatchWindowMs: {
        anyOf: [
          { type: 'null' },
          { type: 'integer', minimum: 0, maximum: matterLimits.maxCallbackBatchWindowMs },
        ],
      },
      defaultStallTimeoutMs: {
        anyOf: [
          { type: 'null' },
          { type: 'integer', minimum: 0, maximum: stallWatchdogLimits.maxTimeoutMs },
        ],
      },
      stallEscalationAlerts: {
        anyOf: [
          { type: 'null' },
          { type: 'integer', minimum: 0, maximum: stallWatchdogLimits.maxEscalationAlerts },
        ],
      },
    },
  },
  contextPacks: contextPacksJsonSchema,
};
export const delegationIdParams = {
  type: 'object',
  required: ['delegationId'],
  properties: { delegationId: uuidParam },
};
export const matterIdParams = {
  type: 'object',
  required: ['matterId'],
  properties: { matterId: uuidParam },
};
export const sessionIdParams = {
  type: 'object',
  required: ['sessionId'],
  properties: { sessionId: sessionIdParam },
};
