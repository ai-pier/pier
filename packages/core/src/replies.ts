import { PierError } from './error.ts';
import type { ApprovalOutcome } from './approval-display.ts';
export type Decision = 'accept' | 'always' | 'decline';
export interface Approval {
  key: string;
  title: string;
  description: string;
  /**
   * Actionable choices projected from the native request. `accept` grants once,
   * `always` grants for the session when the source protocol supports it, and
   * `decline` rejects. The source owns which choices are actually available.
   */
  choices: Decision[];
  /**
   * Optional terminal outcome once resolved, cleanly distinguishing user decline
   * (`denied`), expiration (`timeout`), and turn/session cancel (`interrupted`).
   */
  outcome?: ApprovalOutcome;
}
export interface Question {
  id: string;
  title: string;
  options?: { label: string; value: string; description?: string }[];
  allowCustom: boolean;
  /** Native field for a write-in when it differs from the choice field. */
  customId?: string;
  multiple?: boolean;
  /** Questions are required unless the source explicitly marks them optional. */
  required?: boolean;
}
export interface PendingQuestion {
  /** Opaque identity of the live request, including its source turn and questions. */
  key: string;
  turnId: string;
  blocking: boolean;
  skip: 'local' | 'decline' | 'none';
  questions: Question[];
}
export type QuestionResponse =
  | { key: string; action: 'submit'; answers: Record<string, string[]> }
  | { key: string; action: 'skip' };

/** Validate against the originating adapter's current request immediately before delivery. */
export function validateQuestionResponse(
  pending: PendingQuestion | undefined,
  response: QuestionResponse,
): PendingQuestion {
  if (!pending || pending.key !== response.key)
    throw new PierError('question_stale', '问题已失效或已在其他客户端回答。', 409);
  if (response.action === 'skip') {
    if (pending.skip !== 'decline')
      throw new PierError('invalid_request', '此问题不支持向原会话提交跳过操作。', 400);
    return pending;
  }
  const answers = new Map(Object.entries(response.answers));
  if (!answers.size || [...answers.values()].some((values) => !values.length))
    throw new PierError('invalid_request', '请填写回答。', 400);
  for (const q of pending.questions) {
    const values = answers.get(q.id) ?? [];
    const custom = q.customId ? (answers.get(q.customId) ?? []) : [];
    const count = values.length + custom.length;
    const freeText = q.allowCustom && !q.customId;
    if (
      (!count && q.required !== false) ||
      (!q.multiple && count > 1) ||
      custom.length > 1 ||
      custom.some((v) => !q.allowCustom || !v.trim()) ||
      new Set(values).size !== values.length ||
      values.some((v) => !v.trim() || (!freeText && !q.options?.some((o) => o.value === v)))
    )
      throw new PierError('invalid_request', '请按问题要求填写回答。', 400);
    answers.delete(q.id);
    if (q.customId) answers.delete(q.customId);
  }
  if (answers.size) throw new PierError('invalid_request', '回答包含未知的问题。', 400);
  return pending;
}
export interface ReplyImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  data: string;
}
export interface ReplySettings {
  model?: string;
  effort?: string;
  serviceTier?: string;
  permissionMode?: string;
  /** Model provider profile ID ('native' or a configured proxy gateway ID). */
  provider?: string;
  /** Optional per-call list of tool names disallowed for this session/fork (fail-closed if unsupported). */
  disallowedTools?: string[];
}

export type ReplySettingsConflictField = keyof ReplySettings;

export interface ReplySettingsConflictDetails {
  reason?:
    | 'active_turn'
    | 'model'
    | 'effort'
    | 'serviceTier'
    | 'provider'
    | 'permission'
    | 'managed'
    | 'unsupported';
  fields?: readonly ReplySettingsConflictField[];
  requested?: ReplySettings;
  current?: ReplySettings;
}
export interface PermissionMode {
  id: string;
  label: string;
  description: string;
  isDefault?: boolean;
  requiresConfirmation?: boolean;
}
export type PermissionSemanticTier = 'full' | 'auto' | 'plan' | 'ask' | 'deny';
const permissionSemanticTiers: Readonly<Record<PermissionSemanticTier, readonly string[]>> = {
  full: ['full-access', 'bypassPermissions', 'turbo', 'danger-full-access'],
  auto: ['auto-review', 'auto', 'acceptEdits', 'accept-edits'],
  plan: ['plan', 'read-only'],
  ask: ['ask-user', 'default', 'manual', 'ask'],
  deny: ['dontAsk'],
};
const permissionTierPrivilegeRank: Readonly<Record<PermissionSemanticTier, number>> = {
  plan: 0,
  deny: 0,
  ask: 1,
  auto: 2,
  full: 3,
};
export function permissionSemanticTier(
  mode: string | undefined,
): PermissionSemanticTier | undefined {
  const normalized = mode?.trim();
  if (!normalized) return undefined;
  for (const [tier, ids] of Object.entries(permissionSemanticTiers) as Array<
    [PermissionSemanticTier, readonly string[]]
  >) {
    if (ids.includes(normalized)) return tier;
  }
  return undefined;
}
/**
 * Return the semantic privilege rank for a permission mode:
 * `0` = read-only (`read-only` / `plan` / `dontAsk`), `1` = `ask`, `2` = `auto`, `3` = `full-access`.
 * Unknown modes return `undefined` so ceiling checks fail closed.
 */
export function permissionPrivilegeRank(mode: string | undefined): number | undefined {
  const tier = permissionSemanticTier(mode);
  return tier ? permissionTierPrivilegeRank[tier] : undefined;
}
/** True when `mode` belongs to the lowest read-only privilege tier (`read-only` / `plan` / `dontAsk`). */
export function isReadOnlyPermissionMode(mode: string | undefined): boolean {
  return permissionPrivilegeRank(mode) === 0;
}
/**
 * Check whether `requestedMode` does not exceed an immutable `maxPermissionMode` ceiling.
 * Fails closed: unrecognized modes are rejected unless identical to `maxPermissionMode`.
 */
export function isPermissionModeWithinCeiling(
  requestedMode: string | undefined,
  maxPermissionMode: string,
): boolean {
  const max = maxPermissionMode.trim();
  const req = requestedMode?.trim();
  if (!max || !req) return false;
  if (req === max) return true;
  const maxRank = permissionPrivilegeRank(max);
  const reqRank = permissionPrivilegeRank(req);
  if (maxRank === undefined || reqRank === undefined) return false;
  return reqRank <= maxRank;
}
/**
 * Resolve a concrete runtime permission mode compatible with `ceiling` without ever escalating above it.
 */
export function resolvePermissionModeForCeiling(
  ceiling: string,
  targetModes: readonly PermissionMode[],
): string | undefined {
  const max = ceiling.trim();
  if (!max || targetModes.length === 0) return undefined;
  const exact = targetModes.find((mode) => mode.id === max);
  if (exact) return exact.id;
  const inherited = resolveInheritedPermissionMode(max, targetModes);
  if (inherited && isPermissionModeWithinCeiling(inherited, max)) return inherited;
  if (isReadOnlyPermissionMode(max)) {
    const readOnlyFallback = targetModes.find((mode) => isReadOnlyPermissionMode(mode.id));
    if (readOnlyFallback) return readOnlyFallback.id;
  }
  return undefined;
}
/**
 * Map a source runtime's permission mode to a compatible mode on the target runtime.
 * Prefers exact ID match, then same-tier semantic match. Never silently escalates a
 * lower-privilege mode into a confirmation-gated / full-access tier.
 */
export function resolveInheritedPermissionMode(
  sourceMode: string | undefined,
  targetModes: readonly PermissionMode[],
): string | undefined {
  const source = sourceMode?.trim();
  if (!source || targetModes.length === 0) return undefined;
  const exact = targetModes.find((mode) => mode.id === source);
  if (exact) return exact.id;
  const tier = permissionSemanticTier(source);
  if (!tier) return undefined;
  const candidates =
    source === 'acceptEdits'
      ? ['accept-edits', ...permissionSemanticTiers.auto]
      : permissionSemanticTiers[tier];
  for (const candidate of candidates) {
    const matched = targetModes.find((mode) => mode.id === candidate);
    if (!matched) continue;
    if (tier !== 'full' && matched.requiresConfirmation) continue;
    return matched.id;
  }
  return undefined;
}
export interface ReplyControls {
  model: boolean;
  effort: boolean;
  serviceTier?: boolean;
}
export type EffortKind = 'standard' | 'auto-delegate' | 'persistent';
export type ModelDefaultSource = 'native' | 'inferred';
export const replyEffortIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
export const serviceTierIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

export interface ModelServiceTier {
  id: string;
  name?: string;
  description?: string;
}

export function normalizeServiceTierId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !serviceTierIdPattern.test(trimmed)) return undefined;
  return trimmed;
}

export function normalizeModelServiceTiers(
  raw:
    | readonly (Pick<ModelServiceTier, 'id'> & { name?: unknown; description?: unknown })[]
    | undefined,
): ModelServiceTier[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const byId = new Map<string, ModelServiceTier>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const id = normalizeServiceTierId(entry.id);
    if (!id) continue;
    const name =
      typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined;
    const description =
      typeof entry.description === 'string' && entry.description.trim()
        ? entry.description.trim()
        : undefined;
    const existing = byId.get(id);
    if (existing) {
      byId.set(id, {
        id,
        ...(existing.name || name ? { name: existing.name ?? name } : {}),
        ...(existing.description || description
          ? { description: existing.description ?? description }
          : {}),
      });
      continue;
    }
    byId.set(id, {
      id,
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
    });
  }
  return byId.size > 0 ? [...byId.values()] : undefined;
}
const validEffortKinds = new Set<EffortKind>(['standard', 'auto-delegate', 'persistent']);

const canonicalReplyEffortOrder: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8,
  auto: 9,
};

export interface ReplyEffort {
  id: string;
  description: string;
}

export function normalizeReplyEffortId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !replyEffortIdPattern.test(trimmed)) return undefined;
  const lower = trimmed.toLowerCase();
  return Object.hasOwn(canonicalReplyEffortOrder, lower) ? lower : trimmed;
}

export function compareReplyEffortIds(a: string, b: string): number {
  const rankA = Object.hasOwn(canonicalReplyEffortOrder, a)
    ? canonicalReplyEffortOrder[a]
    : undefined;
  const rankB = Object.hasOwn(canonicalReplyEffortOrder, b)
    ? canonicalReplyEffortOrder[b]
    : undefined;
  if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
  if (rankA !== undefined) return -1;
  if (rankB !== undefined) return 1;
  return 0;
}

export function normalizeReplyEfforts(
  raw: readonly (Pick<ReplyEffort, 'id'> & { description?: unknown })[] | undefined,
): ReplyEffort[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const byId = new Map<string, { effort: ReplyEffort; index: number }>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const id = normalizeReplyEffortId(entry.id);
    if (!id) continue;
    const description = typeof entry.description === 'string' ? entry.description.trim() : '';
    const existing = byId.get(id);
    if (existing) {
      if (!existing.effort.description && description) {
        existing.effort = { id, description };
      }
      continue;
    }
    byId.set(id, { effort: { id, description }, index: byId.size });
  }
  return [...byId.values()]
    .sort((left, right) => {
      const order = compareReplyEffortIds(left.effort.id, right.effort.id);
      return order !== 0 ? order : left.index - right.index;
    })
    .map((entry) => entry.effort);
}

export function normalizeEffortKinds(
  raw: Readonly<Record<string, unknown>> | undefined,
  efforts: readonly ReplyEffort[],
): Record<string, EffortKind> | undefined {
  if (!raw || typeof raw !== 'object' || efforts.length === 0) return undefined;
  const allowed = new Set(efforts.map((entry) => entry.id));
  const out: Record<string, EffortKind> = {};
  for (const [key, value] of Object.entries(raw)) {
    const id = normalizeReplyEffortId(key);
    if (!id || !allowed.has(id)) continue;
    if (typeof value === 'string' && validEffortKinds.has(value as EffortKind)) {
      out[id] = value as EffortKind;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface ReplyModel {
  id: string;
  name: string;
  aliases?: string[];
  description?: string;
  isDefault?: boolean;
  efforts: ReplyEffort[];
  defaultEffort?: string;
  serviceTiers?: readonly ModelServiceTier[];
  defaultServiceTier?: string;
  acceptsImages?: boolean;
  effortKinds?: Record<string, EffortKind>;
  defaultSource?: ModelDefaultSource;
  quotaGroupRef?: string;
}
export interface ReplyModels {
  current?: ReplySettings;
  controls?: ReplyControls;
  models: ReplyModel[];
}
export type ModelCatalogRead = (
  scope: readonly string[],
  load: () => Promise<ReplyModels>,
  currentRevision?: string,
) => Promise<ReplyModels>;
export interface ModelCatalogOptions {
  refresh?: boolean;
  catalog?: ModelCatalogRead;
}
export function findReplyModel(models: readonly ReplyModel[], id?: string): ReplyModel | undefined {
  if (!id) return;
  return (
    models.find((model) => model.id === id) ?? models.find((model) => model.aliases?.includes(id))
  );
}

export interface ResolveCreationProxyModelInput {
  explicitModel?: string;
  rememberedModel?: string;
  providerDefaultModel?: string;
  catalog?: Pick<ReplyModels, 'models' | 'current'>;
}

export type CreationProxyModelSource =
  | 'explicit'
  | 'remembered'
  | 'provider_default'
  | 'catalog_default'
  | 'none';

export interface ResolvedCreationProxyModel {
  model?: string;
  source: CreationProxyModelSource;
}

/**
 * Resolve the effective proxy model for session creation / fork / continue flows:
 * 1. Explicit user selection, preset, or valid inherited model for the target channel
 * 2. Valid remembered model for the same target channel
 * 3. Explicitly configured `defaultModel` on the proxy channel profile
 * 4. Default model (`isDefault === true`) in the target proxy's live model catalog
 */
export function resolveCreationProxyModel(
  input: ResolveCreationProxyModelInput,
): ResolvedCreationProxyModel {
  const explicit = input.explicitModel?.trim();
  if (explicit) return { model: explicit, source: 'explicit' };
  const remembered = input.rememberedModel?.trim();
  if (remembered) return { model: remembered, source: 'remembered' };
  const providerDefault = input.providerDefaultModel?.trim();
  if (providerDefault) return { model: providerDefault, source: 'provider_default' };
  const catalogDefault = input.catalog?.models.find((entry) => entry.isDefault)?.id.trim();
  if (catalogDefault) return { model: catalogDefault, source: 'catalog_default' };
  return { model: undefined, source: 'none' };
}

export function assertServiceTierAllowedInCatalog(
  catalog: Pick<ReplyModels, 'controls' | 'models' | 'current'>,
  settings: Pick<ReplySettings, 'model' | 'serviceTier'>,
  fallbackModel?: string,
): void {
  if (!settings.serviceTier) return;
  const normalizedTier = normalizeServiceTierId(settings.serviceTier);
  if (!normalizedTier) {
    throw new PierError('invalid_request', 'serviceTier 包含非法档位标识。', 400);
  }
  if (catalog.controls?.serviceTier === false) {
    throw new PierError(
      'reply_settings_unavailable',
      '该会话的速度档位由原生客户端管理。',
      409,
      undefined,
      {
        reason: 'serviceTier',
        fields: ['serviceTier'],
        requested: { ...settings, serviceTier: normalizedTier },
      },
    );
  }
  if (catalog.models.length === 0) {
    throw new PierError(
      'reply_settings_invalid',
      '当前模型目录未声明可用速度档位。',
      409,
      undefined,
      {
        reason: 'serviceTier',
        fields: ['serviceTier'],
        requested: { ...settings, serviceTier: normalizedTier },
      },
    );
  }
  const targetModelId =
    settings.model ??
    fallbackModel ??
    catalog.current?.model ??
    catalog.models.find((entry) => entry.isDefault)?.id;
  const model = findReplyModel(catalog.models, targetModelId);
  if (!model || !model.serviceTiers?.some(({ id }) => id === normalizedTier)) {
    throw new PierError('reply_settings_invalid', '所选模型不支持该速度档位。', 409, undefined, {
      reason: 'serviceTier',
      fields: ['serviceTier'],
      requested: { ...settings, serviceTier: normalizedTier },
    });
  }
}

export function assertEffortAllowedInCatalog(
  catalog: Pick<ReplyModels, 'controls' | 'models' | 'current'>,
  settings: Pick<ReplySettings, 'model' | 'effort'>,
  fallbackModel?: string,
): string | undefined {
  if (!settings.effort) return undefined;
  const normalizedEffort = normalizeReplyEffortId(settings.effort);
  if (!normalizedEffort) {
    throw new PierError('reply_settings_invalid', '思考深度标识无效。', 409, undefined, {
      reason: 'effort',
      fields: ['effort'],
      requested: settings,
    });
  }
  if (catalog.controls?.effort === false) {
    throw new PierError(
      'reply_settings_invalid',
      '当前运行时不支持设置思考深度。',
      409,
      undefined,
      {
        reason: 'effort',
        fields: ['effort'],
        requested: { ...settings, effort: normalizedEffort },
      },
    );
  }
  if (!Array.isArray(catalog.models) || catalog.models.length === 0) {
    throw new PierError(
      'reply_settings_invalid',
      '当前模型目录未声明可用思考深度。',
      409,
      undefined,
      {
        reason: 'effort',
        fields: ['effort'],
        requested: { ...settings, effort: normalizedEffort },
      },
    );
  }
  const targetModelId =
    settings.model ??
    fallbackModel ??
    catalog.current?.model ??
    catalog.models.find((entry) => entry.isDefault)?.id ??
    (catalog.models.length === 1 ? catalog.models[0]?.id : undefined);
  const model = findReplyModel(catalog.models, targetModelId);
  const efforts = Array.isArray(model?.efforts) ? model.efforts : [];
  const normalizedLower = normalizedEffort.toLowerCase();
  const matched = efforts.find(
    (entry) => typeof entry?.id === 'string' && entry.id.toLowerCase() === normalizedLower,
  );
  if (!model || !matched) {
    throw new PierError('reply_settings_invalid', '所选模型不支持该思考深度。', 409, undefined, {
      reason: 'effort',
      fields: ['effort'],
      requested: { ...settings, effort: normalizedEffort },
    });
  }
  return matched.id;
}

export function validateReplySettings(
  catalog: ReplyModels,
  settings: ReplySettings,
  hasImages: boolean,
) {
  if (
    (settings.model && catalog.controls?.model === false) ||
    (settings.effort && catalog.controls?.effort === false) ||
    (settings.serviceTier && catalog.controls?.serviceTier === false)
  ) {
    throw new PierError('reply_settings_unavailable', '该会话的这项设置由原生客户端管理。', 409);
  }
  if (!settings.model && !settings.effort && !settings.serviceTier) return;
  const model = findReplyModel(catalog.models, settings.model ?? catalog.current?.model);
  if (
    !model ||
    (settings.effort && !model.efforts.some(({ id }) => id === settings.effort)) ||
    (settings.serviceTier && !model.serviceTiers?.some(({ id }) => id === settings.serviceTier))
  ) {
    throw new PierError(
      'reply_settings_invalid',
      '原生客户端当前不支持所选模型、思考深度或速度档位。',
      409,
    );
  }
  if (hasImages && model.acceptsImages === false)
    throw new PierError('image_input_unavailable', '所选模型不支持图片输入。', 409);
}
export const replyImageLimits = {
  count: 4,
  bytesPerImage: 4 * 1024 * 1024,
  totalBytes: 8 * 1024 * 1024,
} as const;
