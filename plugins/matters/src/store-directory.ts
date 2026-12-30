import { normalizeDisallowedTools, type PeerMessageReplyMode } from '@ai-pier/core';
import {
  cleanDirectoryMaxRelayRounds,
  cleanDirectoryNullableText,
  cleanDirectoryOptionalText,
  cleanDirectoryRequiredText,
  cleanDirectorySessionId,
  directoryLimits,
  type CreateExternalCoordinatorInput,
  type DirectoryCallAudit,
  type DirectoryCallStatus,
  type ExternalCoordinatorEntry,
  type UpdateExternalCoordinatorInput,
} from './directory-model.ts';

export type ExternalCoordinatorRow = {
  id: string;
  name: string;
  module: string;
  description: string;
  session_id: string;
  matter_id: string | null;
  owner_name: string | null;
  enabled: number | boolean;
  max_relay_rounds: number | string;
  default_disallowed_tools_json: string | null;
  created_at: string;
  updated_at: string;
};

export type DirectoryCallRow = {
  id: string;
  directory_id: string;
  directory_name: string;
  from_session_id: string | null;
  target_session_id: string;
  request_id: string;
  relay_round: number | string;
  reply_mode: string;
  status: string;
  error_code: string | null;
  message_preview: string;
  request_fingerprint?: string | null;
  created_at: string;
};

function parseDisallowedToolsJson(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    return normalizeDisallowedTools(parsed.filter((v): v is string => typeof v === 'string'));
  } catch {
    return undefined;
  }
}

export function mapExternalCoordinator(row: ExternalCoordinatorRow): ExternalCoordinatorEntry {
  const defaultDisallowedTools = parseDisallowedToolsJson(row.default_disallowed_tools_json);
  return {
    id: row.id,
    name: row.name,
    module: row.module,
    description: row.description,
    sessionId: row.session_id,
    ...(row.matter_id && { matterId: row.matter_id }),
    ...(row.owner_name && { ownerName: row.owner_name }),
    enabled: Boolean(typeof row.enabled === 'boolean' ? row.enabled : Number(row.enabled)),
    maxRelayRounds: Number(row.max_relay_rounds),
    ...(defaultDisallowedTools?.length && { defaultDisallowedTools }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapDirectoryCall(row: DirectoryCallRow): DirectoryCallAudit {
  return {
    id: row.id,
    directoryId: row.directory_id,
    directoryName: row.directory_name,
    ...(row.from_session_id && { fromSessionId: row.from_session_id }),
    targetSessionId: row.target_session_id,
    requestId: row.request_id,
    relayRound: Number(row.relay_round),
    replyMode: row.reply_mode as PeerMessageReplyMode,
    status: row.status as DirectoryCallStatus,
    ...(row.error_code && { errorCode: row.error_code }),
    messagePreview: row.message_preview,
    ...(row.request_fingerprint && { requestFingerprint: row.request_fingerprint }),
    createdAt: row.created_at,
  };
}

export function normalizeDirectoryCreateFields(input: CreateExternalCoordinatorInput) {
  const name = cleanDirectoryRequiredText(input.name, '对外主控名称', directoryLimits.nameChars);
  const module = cleanDirectoryRequiredText(
    input.module,
    '负责模块/仓库标签',
    directoryLimits.moduleChars,
  );
  const description = cleanDirectoryOptionalText(
    input.description,
    '对外能力与边界说明',
    directoryLimits.descriptionChars,
  );
  const sessionId = cleanDirectorySessionId(input.sessionId);
  const matterId = cleanDirectoryNullableText(
    input.matterId,
    '关联事项 ID',
    directoryLimits.matterIdChars,
  );
  const ownerName = cleanDirectoryNullableText(
    input.ownerName,
    '负责人显示名',
    directoryLimits.ownerNameChars,
  );
  const enabled = input.enabled ?? true;
  const maxRelayRounds = cleanDirectoryMaxRelayRounds(input.maxRelayRounds);
  const tools = normalizeDisallowedTools(input.defaultDisallowedTools);
  return {
    name,
    module,
    description,
    sessionId,
    matterId: matterId ?? null,
    ownerName: ownerName ?? null,
    enabled,
    maxRelayRounds,
    defaultDisallowedToolsJson: tools ? JSON.stringify(tools) : null,
  };
}

export function normalizeDirectoryPatchFields(
  input: UpdateExternalCoordinatorInput,
  existing: ExternalCoordinatorEntry,
) {
  const name =
    input.name !== undefined
      ? cleanDirectoryRequiredText(input.name, '对外主控名称', directoryLimits.nameChars)
      : existing.name;
  const module =
    input.module !== undefined
      ? cleanDirectoryRequiredText(input.module, '负责模块/仓库标签', directoryLimits.moduleChars)
      : existing.module;
  const description =
    input.description !== undefined
      ? cleanDirectoryOptionalText(
          input.description,
          '对外能力与边界说明',
          directoryLimits.descriptionChars,
        )
      : existing.description;
  const sessionId =
    input.sessionId !== undefined ? cleanDirectorySessionId(input.sessionId) : existing.sessionId;
  const matterId =
    input.matterId !== undefined
      ? (cleanDirectoryNullableText(input.matterId, '关联事项 ID', directoryLimits.matterIdChars) ??
        null)
      : (existing.matterId ?? null);
  const ownerName =
    input.ownerName !== undefined
      ? (cleanDirectoryNullableText(
          input.ownerName,
          '负责人显示名',
          directoryLimits.ownerNameChars,
        ) ?? null)
      : (existing.ownerName ?? null);
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled;
  const maxRelayRounds = cleanDirectoryMaxRelayRounds(
    input.maxRelayRounds,
    existing.maxRelayRounds,
  );
  let defaultDisallowedToolsJson: string | null;
  if (input.defaultDisallowedTools === undefined) {
    defaultDisallowedToolsJson = existing.defaultDisallowedTools?.length
      ? JSON.stringify(existing.defaultDisallowedTools)
      : null;
  } else if (input.defaultDisallowedTools === null) {
    defaultDisallowedToolsJson = null;
  } else {
    const tools = normalizeDisallowedTools(input.defaultDisallowedTools);
    defaultDisallowedToolsJson = tools ? JSON.stringify(tools) : null;
  }
  return {
    name,
    module,
    description,
    sessionId,
    matterId,
    ownerName,
    enabled,
    maxRelayRounds,
    defaultDisallowedToolsJson,
  };
}

export function matchesDirectoryKeyword(
  entry: ExternalCoordinatorEntry,
  rawQuery?: string,
): boolean {
  const q = rawQuery?.trim().toLowerCase();
  if (!q) return true;
  return (
    entry.name.toLowerCase().includes(q) ||
    entry.module.toLowerCase().includes(q) ||
    entry.description.toLowerCase().includes(q) ||
    (entry.ownerName?.toLowerCase().includes(q) ?? false) ||
    entry.sessionId.toLowerCase().includes(q)
  );
}

export function clampDirectoryCallsLimit(limit?: number): number {
  if (limit === undefined) return directoryLimits.defaultCallsLimit;
  if (!Number.isInteger(limit) || limit < 1) return directoryLimits.defaultCallsLimit;
  return Math.min(limit, directoryLimits.maxCallsLimit);
}

export * from './store-directory-sqlite.ts';
export * from './store-directory-postgres.ts';
