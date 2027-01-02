import type { Agent } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';
import type {
  CaptainChannelOverride,
  CaptainChoiceOption,
  CaptainChoiceReason,
  CaptainChoiceRecord,
  CaptainChoiceState,
  CaptainCursorRecord,
  CaptainDecisionSeverity,
  CaptainDecisionSourceKind,
  CaptainEventType,
  CaptainGeneration,
  CaptainGenerationState,
  CaptainInboxBucket,
  CaptainInboxItem,
  CaptainInboxPriority,
  CaptainInboxState,
  CaptainInstance,
  CaptainOutboxRecord,
  CaptainOutboxState,
  CaptainPolicyEntry,
  CaptainPreference,
  CaptainRouteAction,
  CaptainRouteCallbackOutcome,
  CaptainRouteReceipt,
  CaptainRouteRecord,
  CaptainRouteState,
  CaptainRouteWatchState,
  CaptainSubjectRecord,
  CaptainTriageQueueItem,
  CaptainTriageState,
  CaptainTriageVerdict,
  CaptainTurnRecord,
  CaptainTurnState,
} from '../model.ts';
import { parseCaptainScopeJson } from '../scope.ts';
import { parseDecisionOptionsJson, parseEvidenceJson } from './triage-mappers.ts';

export interface RawCaptainRow extends Record<string, unknown> {
  workspace_id: string;
  owner_id: string;
  id: string;
  name: string;
  enabled: number | boolean;
  agent: string;
  provider: string | null;
  model: string | null;
  effort?: string | null;
  permission_mode?: string | null;
  cwd: string;
  session_id: string | null;
  generation: number | string;
  scope_json: string;
  policy_revision: number | string;
  version: number | string;
  created_at: string;
  updated_at: string;
}

export function mapCaptainRow(row: RawCaptainRow): CaptainInstance {
  const { scope, corrupted } = parseCaptainScopeJson(row.scope_json);
  return {
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    id: row.id,
    name: row.name,
    enabled: row.enabled === true || row.enabled === 1,
    agent: row.agent as Agent,
    ...(row.provider && { provider: row.provider }),
    ...(row.model && { model: row.model }),
    ...(row.effort && { effort: row.effort }),
    ...(row.permission_mode && { permissionMode: row.permission_mode }),
    cwd: row.cwd,
    ...(row.session_id && { sessionId: row.session_id }),
    generation: Number(row.generation),
    scope,
    ...(corrupted && { scopeCorrupted: true }),
    policyRevision: Number(row.policy_revision),
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface RawGenerationRow extends Record<string, unknown> {
  captain_id: string;
  generation: number | string;
  create_request_id: string;
  session_id: string | null;
  state: string;
  channel_override_json?: string | null;
  seeded_at: string | null;
  retired_at: string | null;
  created_at: string;
  updated_at: string;
}

function parseChannelOverrideJson(raw?: string | null): CaptainChannelOverride | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    const out: CaptainChannelOverride = {};
    if (typeof rec.agent === 'string' && rec.agent.trim()) out.agent = rec.agent.trim() as Agent;
    if (typeof rec.provider === 'string' || rec.provider === null) out.provider = rec.provider;
    if (typeof rec.model === 'string' || rec.model === null) out.model = rec.model;
    if (typeof rec.effort === 'string' || rec.effort === null) out.effort = rec.effort;
    if (typeof rec.permissionMode === 'string' || rec.permissionMode === null) {
      out.permissionMode = rec.permissionMode;
    }
    if (typeof rec.cwd === 'string' && rec.cwd.trim()) out.cwd = rec.cwd.trim();
    return Object.keys(out).length > 0 ? out : undefined;
  } catch (err) {
    console.warn(
      '[pier.captain] Ignoring invalid channel_override_json:',
      err instanceof Error ? err.message : String(err),
    );
    return undefined;
  }
}

export function mapGenerationRow(row: RawGenerationRow): CaptainGeneration {
  const channelOverride = parseChannelOverrideJson(row.channel_override_json);
  return {
    captainId: row.captain_id,
    generation: Number(row.generation),
    createRequestId: row.create_request_id,
    ...(row.session_id && { sessionId: row.session_id }),
    state: row.state as CaptainGenerationState,
    ...(channelOverride && { channelOverride }),
    ...(row.seeded_at && { seededAt: row.seeded_at }),
    ...(row.retired_at && { retiredAt: row.retired_at }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface RawSubjectRow extends Record<string, unknown> {
  captain_id: string;
  subject_id: string;
  subject_role: string;
  subject_metadata: string | null;
  captured_at: string;
}

export function mapSubjectRow(row: RawSubjectRow): CaptainSubjectRecord {
  let metadata: Record<string, unknown> | undefined;
  if (row.subject_metadata) {
    metadata = JSON.parse(row.subject_metadata) as Record<string, unknown>;
  }
  const subject: PluginSubject = {
    id: row.subject_id,
    role: row.subject_role === 'user' ? 'user' : 'admin',
    ...(metadata !== undefined && { metadata }),
  };
  return {
    captainId: row.captain_id,
    subject,
    capturedAt: row.captured_at,
  };
}

export interface RawPreferenceRow extends Record<string, unknown> {
  workspace_id: string;
  owner_id: string;
  default_captain_id: string | null;
  updated_at: string;
}

export function mapPreferenceRow(row: RawPreferenceRow): CaptainPreference {
  return {
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    ...(row.default_captain_id && { defaultCaptainId: row.default_captain_id }),
    updatedAt: row.updated_at,
  };
}

export interface RawPolicyRow extends Record<string, unknown> {
  captain_id: string;
  key: string;
  value: string;
  revision: number | string;
  updated_at: string;
}

export function mapPolicyRow(row: RawPolicyRow): CaptainPolicyEntry {
  return {
    captainId: row.captain_id,
    key: row.key,
    value: row.value,
    revision: Number(row.revision),
    updatedAt: row.updated_at,
  };
}

export interface RawTurnRow extends Record<string, unknown> {
  id: string;
  captain_id: string;
  generation: number | string;
  source_turn_id: string;
  input_request_id: string;
  input_ref: string;
  state: string;
  created_at: string;
  updated_at: string;
}

export function mapTurnRow(row: RawTurnRow): CaptainTurnRecord {
  return {
    id: row.id,
    captainId: row.captain_id,
    generation: Number(row.generation),
    sourceTurnId: row.source_turn_id,
    inputRequestId: row.input_request_id,
    inputRef: row.input_ref,
    state: row.state as CaptainTurnState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface RawRouteRow extends Record<string, unknown> {
  id: string;
  captain_id: string;
  generation: number | string;
  source_turn_id: string;
  item_key: string;
  action: string;
  state: string;
  intent_ref: string;
  target_matter_id: string | null;
  target_session_id: string | null;
  request_id: string | null;
  receipt_json: string | null;
  error_code: string | null;
  error_message: string | null;
  watch_state?: string | null;
  watch_baseline_turn_id?: string | null;
  watch_baseline_at?: string | null;
  watch_merge_key?: string | null;
  callback_request_id?: string | null;
  callback_outcome?: string | null;
  settled_at?: string | null;
  version: number | string;
  created_at: string;
  updated_at: string;
}

export function mapRouteRow(row: RawRouteRow): CaptainRouteRecord {
  return {
    id: row.id,
    captainId: row.captain_id,
    generation: Number(row.generation),
    sourceTurnId: row.source_turn_id,
    itemKey: row.item_key,
    action: row.action as CaptainRouteAction,
    state: row.state as CaptainRouteState,
    intentRef: row.intent_ref,
    ...(row.target_matter_id && { targetMatterId: row.target_matter_id }),
    ...(row.target_session_id && { targetSessionId: row.target_session_id }),
    ...(row.request_id && { requestId: row.request_id }),
    ...(row.receipt_json && { receipt: JSON.parse(row.receipt_json) as CaptainRouteReceipt }),
    ...(row.error_code && { errorCode: row.error_code }),
    ...(row.error_message && { errorMessage: row.error_message }),
    ...(row.watch_state && { watchState: row.watch_state as CaptainRouteWatchState }),
    ...(row.watch_baseline_turn_id && { watchBaselineTurnId: row.watch_baseline_turn_id }),
    ...(row.watch_baseline_at && { watchBaselineAt: row.watch_baseline_at }),
    ...(row.watch_merge_key && { watchMergeKey: row.watch_merge_key }),
    ...(row.callback_request_id && { callbackRequestId: row.callback_request_id }),
    ...(row.callback_outcome && {
      callbackOutcome: row.callback_outcome as CaptainRouteCallbackOutcome,
    }),
    ...(row.settled_at && { settledAt: row.settled_at }),
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface RawChoiceRow extends Record<string, unknown> {
  id: string;
  route_id: string;
  captain_id: string;
  source_turn_id: string;
  options_json: string;
  selected_option_id: string | null;
  reason: string;
  state: string;
  version: number | string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export function mapChoiceRow(row: RawChoiceRow): CaptainChoiceRecord {
  return {
    id: row.id,
    routeId: row.route_id,
    captainId: row.captain_id,
    sourceTurnId: row.source_turn_id,
    options: JSON.parse(row.options_json) as CaptainChoiceOption[],
    ...(row.selected_option_id && { selectedOptionId: row.selected_option_id }),
    reason: row.reason as CaptainChoiceReason,
    state: row.state as CaptainChoiceState,
    version: Number(row.version),
    ...(row.expires_at && { expiresAt: row.expires_at }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface RawInboxRow extends Record<string, unknown> {
  id: string;
  captain_id: string;
  owner_id: string;
  matter_id: string;
  matter_title: string;
  session_id: string;
  session_title?: string | null;
  source_turn_id: string;
  anchor_turn_id?: string | null;
  source_message_id?: string | null;
  dedupe_key?: string | null;
  event_cursor: number | string | null;
  bucket: string;
  priority: string;
  severity?: string | null;
  source_kind?: string | null;
  question?: string | null;
  why_needs_user?: string | null;
  evidence_json?: string | null;
  options_json?: string | null;
  triage_reason?: string | null;
  verdict?: string | null;
  summary: string;
  detail_ref: string | null;
  state: string;
  snooze_until: string | null;
  reply_request_id: string | null;
  peer_source_session_id?: string | null;
  superseded_by_item_id?: string | null;
  close_reason?: string | null;
  version: number | string;
  created_at: string;
  updated_at: string;
}

export function mapInboxRow(row: RawInboxRow): CaptainInboxItem {
  const evidence = parseEvidenceJson(row.evidence_json);
  const options = parseDecisionOptionsJson(row.options_json);
  return {
    id: row.id,
    captainId: row.captain_id,
    ownerId: row.owner_id,
    matterId: row.matter_id,
    matterTitle: row.matter_title,
    sessionId: row.session_id,
    ...(row.session_title && { sessionTitle: row.session_title }),
    sourceTurnId: row.anchor_turn_id ?? row.source_turn_id,
    ...(row.source_message_id && { sourceMessageId: row.source_message_id }),
    ...(row.dedupe_key && { dedupeKey: row.dedupe_key }),
    ...(row.event_cursor !== null && { eventCursor: Number(row.event_cursor) }),
    bucket: row.bucket as CaptainInboxBucket,
    priority: row.priority as CaptainInboxPriority,
    ...(row.severity && { severity: row.severity as CaptainDecisionSeverity }),
    ...(row.source_kind && { sourceKind: row.source_kind as CaptainDecisionSourceKind }),
    ...(row.question && { question: row.question }),
    ...(row.why_needs_user && { whyNeedsUser: row.why_needs_user }),
    ...(evidence && { evidence }),
    ...(options && { options }),
    ...(row.triage_reason && { triageReason: row.triage_reason }),
    ...(row.verdict && { verdict: row.verdict as CaptainTriageVerdict }),
    summary: row.summary,
    ...(row.detail_ref && { detailRef: row.detail_ref }),
    state: row.state as CaptainInboxState,
    ...(row.snooze_until && { snoozeUntil: row.snooze_until }),
    ...(row.reply_request_id && { replyRequestId: row.reply_request_id }),
    ...(row.peer_source_session_id && { peerSourceSessionId: row.peer_source_session_id }),
    ...(row.superseded_by_item_id && { supersededByItemId: row.superseded_by_item_id }),
    ...(row.close_reason && { closeReason: row.close_reason }),
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface RawTriageRow extends Record<string, unknown> {
  id: string;
  captain_id: string;
  item_id: string;
  state: string;
  available_at: string;
  batch_id: string | null;
  claim_version: number | string;
  created_at: string;
  updated_at: string;
}

export function mapTriageRow(row: RawTriageRow): CaptainTriageQueueItem {
  return {
    id: row.id,
    captainId: row.captain_id,
    itemId: row.item_id,
    state: row.state as CaptainTriageState,
    availableAt: row.available_at,
    ...(row.batch_id && { batchId: row.batch_id }),
    claimVersion: Number(row.claim_version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface RawCursorRow extends Record<string, unknown> {
  workspace_id: string;
  consumer: string;
  epoch: string;
  cursor: number | string;
  updated_at: string;
}

export function mapCursorRow(row: RawCursorRow): CaptainCursorRecord {
  return {
    workspaceId: row.workspace_id,
    consumer: row.consumer,
    epoch: row.epoch,
    cursor: Number(row.cursor),
    updatedAt: row.updated_at,
  };
}

export interface RawOutboxRow extends Record<string, unknown> {
  event_key: string;
  owner_id: string;
  type: string;
  resource_id: string;
  revision: number | string;
  payload_json: string;
  state: string;
  created_at: string;
  updated_at: string;
}

export function mapOutboxRow(row: RawOutboxRow): CaptainOutboxRecord {
  return {
    eventKey: row.event_key,
    ownerId: row.owner_id,
    type: row.type as CaptainEventType,
    resourceId: row.resource_id,
    revision: Number(row.revision),
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    state: row.state as CaptainOutboxState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
