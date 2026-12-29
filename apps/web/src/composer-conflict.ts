import type { Access, ReplySettings } from '@ai-pier/core';
import {
  compactReplySettings,
  isActiveTurnInput,
  resolveCurrentDelivery,
  SETTINGS_CONFLICT_CODE,
  type ReplySubmissionFacts,
} from './reply-submission.ts';

export type SettingsConflictReason =
  | 'permission'
  | 'model'
  | 'effort'
  | 'serviceTier'
  | 'provider'
  | 'managed'
  | 'multiple'
  | 'unknown';

export type SettingsConflictAction = 'interject' | 'queue' | 'next-turn' | 'none';

export interface SettingsConflictErrorFact {
  code?: string;
  status?: number;
  message?: string;
  requestId?: string;
  details?: unknown;
}

export interface DeriveSettingsConflictInput {
  error?: SettingsConflictErrorFact;
  accessMode: Access['mode'];
  canSteer: boolean;
  canQueue: boolean;
  /** Native turn-bound queue (`Boolean(queueableTurnId)`), distinct from daemon FIFO queue. */
  canNativeQueue?: boolean;
  /** Daemon-level durable FIFO queue, which dispatches as a fresh next turn once idle. */
  canDaemonQueue?: boolean;
  preferQueue?: boolean;
  activityState?: string;
  canConfigureReply?: boolean;
  stagedSettings?: ReplySettings | null;
  requestSettings?: ReplySettings | null;
  currentSettings?: ReplySettings | null;
}

export interface SettingsConflictDecision {
  code: typeof SETTINGS_CONFLICT_CODE;
  reason: SettingsConflictReason;
  fields: Array<keyof ReplySettings>;
  action: SettingsConflictAction;
  active: boolean;
  blocked: boolean;
  appliesSettingsNextTurn: boolean;
  holdsSettings: boolean;
  requestedSettings?: ReplySettings;
}

const fieldAliases: Record<string, keyof ReplySettings> = {
  model: 'model',
  modelmode: 'model',
  effort: 'effort',
  reasoningeffort: 'effort',
  servicetier: 'serviceTier',
  speed: 'serviceTier',
  fastmode: 'serviceTier',
  provider: 'provider',
  channel: 'provider',
  permission: 'permissionMode',
  permissions: 'permissionMode',
  permissionmode: 'permissionMode',
};

const reasonAliases: Record<string, SettingsConflictReason> = {
  active_turn: 'multiple',
  model: 'model',
  effort: 'effort',
  servicetier: 'serviceTier',
  provider: 'provider',
  permission: 'permission',
  managed: 'managed',
  unsupported: 'managed',
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeField(value: unknown): keyof ReplySettings | undefined {
  if (typeof value !== 'string') return undefined;
  return fieldAliases[
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z]/g, '')
  ];
}

function fieldsFromDetails(details: unknown): Array<keyof ReplySettings> {
  const value = record(details);
  if (!value) return [];
  const rawFields = value.fields ?? value.changedFields ?? value.setting ?? value.field;
  const list = Array.isArray(rawFields) ? rawFields : rawFields ? [rawFields] : [];
  const fields = list
    .map(normalizeField)
    .filter((field): field is keyof ReplySettings => field !== undefined);
  if (fields.length) return [...new Set(fields)];
  return (['model', 'effort', 'serviceTier', 'provider', 'permissionMode'] as const).filter(
    (field) => Object.prototype.hasOwnProperty.call(value, field),
  );
}

function reasonFromDetails(details: unknown): SettingsConflictReason | undefined {
  const value = record(details);
  const rawReason = value?.reason ?? value?.kind ?? value?.type;
  if (typeof rawReason !== 'string') return undefined;
  return reasonAliases[rawReason.trim().toLowerCase()];
}

const fieldReasons: Partial<Record<keyof ReplySettings, SettingsConflictReason>> = {
  model: 'model',
  effort: 'effort',
  serviceTier: 'serviceTier',
  provider: 'provider',
  permissionMode: 'permission',
};

function reasonFromFields(fields: Array<keyof ReplySettings>): SettingsConflictReason {
  if (fields.length === 0) return 'unknown';
  if (fields.length > 1) return 'multiple';
  return fieldReasons[fields[0]] ?? 'unknown';
}

export function deriveSettingsConflict(
  input: DeriveSettingsConflictInput,
): SettingsConflictDecision | null {
  if (input.error?.code !== SETTINGS_CONFLICT_CODE) return null;

  const detailsRecord = record(input.error.details);
  const requestedFromDetails = compactReplySettings(
    detailsRecord?.requested && typeof detailsRecord.requested === 'object'
      ? (detailsRecord.requested as ReplySettings)
      : undefined,
  );
  const requestedSettings = compactReplySettings(input.requestSettings ?? requestedFromDetails);
  const stagedSettings = compactReplySettings(input.stagedSettings);
  const effectiveSettings = requestedSettings ?? stagedSettings;
  const detailFields = fieldsFromDetails(input.error.details);
  const settingFields = (
    ['model', 'effort', 'serviceTier', 'provider', 'permissionMode'] as const
  ).filter((field) => effectiveSettings?.[field]);
  const fields = [...new Set([...detailFields, ...settingFields])];
  const detailsReason = reasonFromDetails(input.error.details);
  const reason = detailsReason ?? reasonFromFields(fields);

  const hasNativeQueue =
    input.canNativeQueue !== undefined
      ? input.canNativeQueue
      : input.canQueue && !input.canDaemonQueue;
  const hasDaemonQueue = Boolean(input.canDaemonQueue);
  const canAnyQueue = input.canQueue || hasNativeQueue || hasDaemonQueue;
  const facts: ReplySubmissionFacts = {
    steerableTurnId: input.canSteer ? 'current' : undefined,
    queueableTurnId: hasNativeQueue ? 'current' : undefined,
    canDaemonQueue: hasDaemonQueue,
    activityState: input.activityState,
    preferQueue: input.preferQueue,
  };
  const active = isActiveTurnInput(facts);
  const blocked = !input.canSteer && !canAnyQueue && input.accessMode !== 'reply';

  let action: SettingsConflictAction;
  if (blocked) action = 'none';
  else if (active) action = resolveCurrentDelivery(facts)?.mode === 'queue' ? 'queue' : 'interject';
  else action = 'next-turn';

  return {
    code: SETTINGS_CONFLICT_CODE,
    reason,
    fields,
    action,
    active,
    blocked,
    holdsSettings: active && !blocked && Boolean(stagedSettings),
    appliesSettingsNextTurn:
      !active && !blocked && Boolean(input.canConfigureReply) && Boolean(stagedSettings),
    ...(effectiveSettings && { requestedSettings: effectiveSettings }),
  };
}
