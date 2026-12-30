import {
  PierError,
  normalizeDisallowedTools,
  peerMessageReplyModes,
  peerSessionIdPattern,
  type PeerMessageReplyMode,
  type Receipt,
} from '@ai-pier/core';

export const directoryCallStatuses = ['sent', 'blocked_loop', 'failed'] as const;
export type DirectoryCallStatus = (typeof directoryCallStatuses)[number];

export const directoryLimits = {
  nameChars: 120,
  moduleChars: 160,
  descriptionChars: 1000,
  ownerNameChars: 120,
  sessionIdChars: 200,
  matterIdChars: 128,
  minRelayRounds: 1,
  maxRelayRounds: 10,
  defaultRelayRounds: 3,
  messagePreviewChars: 240,
  callTextChars: 32_000,
  relayWindowMs: 10 * 60 * 1000,
  defaultCallsLimit: 50,
  maxCallsLimit: 200,
} as const;

export interface ExternalCoordinatorEntry {
  id: string;
  name: string;
  module: string;
  description: string;
  sessionId: string;
  matterId?: string;
  ownerName?: string;
  enabled: boolean;
  maxRelayRounds: number;
  defaultDisallowedTools?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateExternalCoordinatorInput {
  name: string;
  module: string;
  description?: string;
  sessionId: string;
  matterId?: string;
  ownerName?: string;
  enabled?: boolean;
  maxRelayRounds?: number;
  defaultDisallowedTools?: string[];
}

export interface UpdateExternalCoordinatorInput {
  name?: string;
  module?: string;
  description?: string;
  sessionId?: string;
  matterId?: string | null;
  ownerName?: string | null;
  enabled?: boolean;
  maxRelayRounds?: number;
  defaultDisallowedTools?: string[] | null;
}

export interface ListExternalCoordinatorsFilter {
  q?: string;
  enabledOnly?: boolean;
}

export interface DirectoryCallAudit {
  id: string;
  directoryId: string;
  directoryName: string;
  fromSessionId?: string;
  targetSessionId: string;
  requestId: string;
  relayRound: number;
  replyMode: PeerMessageReplyMode;
  status: DirectoryCallStatus;
  errorCode?: string;
  messagePreview: string;
  requestFingerprint?: string;
  createdAt: string;
}

export interface RecordDirectoryCallInput {
  directoryId: string;
  directoryName: string;
  fromSessionId?: string;
  targetSessionId: string;
  requestId: string;
  relayRound: number;
  replyMode: PeerMessageReplyMode;
  status: DirectoryCallStatus;
  errorCode?: string;
  messagePreview: string;
  requestFingerprint?: string;
  createdAt?: string;
}

export type DirectoryCallClaimState = 'claimed' | 'dispatching' | 'delivered';

export interface DirectoryCallClaim {
  requestId: string;
  directoryId: string;
  directoryName: string;
  fromSessionId?: string;
  targetSessionId: string;
  replyMode: PeerMessageReplyMode;
  messagePreview: string;
  requestFingerprint: string;
  ownerInstanceId: string;
  state: DirectoryCallClaimState;
  relayRound?: number;
  dispatchedPayloadJson?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimDirectoryCallInput {
  requestId: string;
  directoryId: string;
  directoryName: string;
  fromSessionId?: string;
  targetSessionId: string;
  replyMode: PeerMessageReplyMode;
  messagePreview: string;
  requestFingerprint: string;
  ownerInstanceId: string;
  relayRound?: number;
}

export type ClaimDirectoryCallResult =
  | { claimed: true; claim: DirectoryCallClaim }
  | { claimed: false; existing: DirectoryCallClaim };

export interface ListDirectoryCallsFilter {
  directoryId?: string;
  limit?: number;
}

export interface CallExternalCoordinatorInput {
  text: string;
  fromSessionId?: string;
  replyMode?: PeerMessageReplyMode;
  relayRound?: number;
  requestId?: string;
  disallowedTools?: string[];
}

export interface CallExternalCoordinatorResult {
  entry: ExternalCoordinatorEntry;
  call: DirectoryCallAudit;
  receipt: Receipt;
}

export function cleanDirectoryRequiredText(value: string, label: string, maxChars: number): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new PierError('invalid_request', `${label}不能为空。`, 400);
  }
  if (trimmed.length > maxChars) {
    throw new PierError('invalid_request', `${label}长度不能超过 ${maxChars} 字符。`, 400);
  }
  return trimmed;
}

export function cleanDirectoryOptionalText(
  value: string | undefined,
  label: string,
  maxChars: number,
): string {
  const trimmed = (value ?? '').trim();
  if (trimmed.length > maxChars) {
    throw new PierError('invalid_request', `${label}长度不能超过 ${maxChars} 字符。`, 400);
  }
  return trimmed;
}

export function cleanDirectoryNullableText(
  value: string | null | undefined,
  label: string,
  maxChars: number,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxChars) {
    throw new PierError('invalid_request', `${label}长度不能超过 ${maxChars} 字符。`, 400);
  }
  return trimmed;
}

export function cleanDirectorySessionId(value: string, label = '目标会话 ID'): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > directoryLimits.sessionIdChars) {
    throw new PierError('invalid_request', `${label}格式无效。`, 400);
  }
  if (!peerSessionIdPattern.test(trimmed)) {
    throw new PierError('invalid_request', `${label}格式无效。`, 400);
  }
  return trimmed;
}

export function cleanDirectoryMaxRelayRounds(
  value: number | undefined,
  fallback: number = directoryLimits.defaultRelayRounds,
): number {
  if (value === undefined) return fallback;
  if (
    !Number.isInteger(value) ||
    value < directoryLimits.minRelayRounds ||
    value > directoryLimits.maxRelayRounds
  ) {
    throw new PierError(
      'invalid_request',
      `最大互回轮次（maxRelayRounds）必须是 ${directoryLimits.minRelayRounds} 到 ${directoryLimits.maxRelayRounds} 的整数。`,
      400,
    );
  }
  return value;
}

export function cleanDirectoryReplyMode(
  value: PeerMessageReplyMode | undefined,
  hasFromSessionId: boolean,
): PeerMessageReplyMode {
  if (value === undefined) {
    return hasFromSessionId ? 'send-back' : 'caller-waits';
  }
  if (!(peerMessageReplyModes as readonly string[]).includes(value)) {
    throw new PierError('invalid_request', 'replyMode 无效。', 400);
  }
  if (value === 'send-back' && !hasFromSessionId) {
    throw new PierError('invalid_request', 'replyMode="send-back" 需要提供来源会话 ID。', 400);
  }
  return value;
}

/**
 * Redact obvious bearer/basic/digest headers and credential key-value pairs before storing an
 * audit preview. Strictly capped at 240 chars so full prompt bodies or secrets are never persisted.
 */
export function sanitizeDirectoryMessagePreview(rawText: string): string {
  const collapsed = rawText.replace(/\s+/g, ' ').trim();
  const redacted = collapsed
    .replace(
      /\bAuthorization\s*:\s*Digest\s+(?:[A-Za-z0-9_-]+\s*=\s*(?:"[^"]*"|[^\s,]+)\s*,?\s*)+/gi,
      'Authorization: [REDACTED] ',
    )
    .replace(/\bAuthorization\s*:\s*(?:Bearer|Basic)\s+\S+/gi, 'Authorization: [REDACTED]')
    .replace(/\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
    .replace(/\b(?:sk|pk|tok|token|secret)[_-][A-Za-z0-9._-]{8,}\b/gi, '[REDACTED]')
    .replace(
      /\b([\w-]*(?:token|key|secret|password|passwd|auth)[\w-]*)\s*[:=]\s*\S+/gi,
      (_m, key: string) => `${key}=[REDACTED]`,
    );
  return Array.from(redacted.replace(/\s+/g, ' ').trim())
    .slice(0, directoryLimits.messagePreviewChars)
    .join('')
    .trimEnd();
}

/** Merge directory default and per-call `disallowedTools` (deduped union); undefined when empty. */
export function mergeDirectoryDisallowedTools(
  entryTools: readonly string[] | undefined,
  callTools: readonly string[] | undefined,
): string[] | undefined {
  const left = normalizeDisallowedTools(entryTools);
  const right = normalizeDisallowedTools(callTools);
  if (!left?.length && !right?.length) return undefined;
  return normalizeDisallowedTools([...(left ?? []), ...(right ?? [])]);
}

/** Build a concise, neutral anti-loop header prepended to cross-coordinator directory calls. */
export function formatDirectoryCallEnvelope(input: {
  directoryName: string;
  relayRound: number;
  maxRelayRounds: number;
  replyMode: PeerMessageReplyMode;
  text: string;
}): string {
  const safeName = input.directoryName.replace(/[\r\n\[\]]+/g, ' ').trim();
  const header = `[external-directory-call round=${input.relayRound}/${input.maxRelayRounds} target=${safeName} replyMode=${input.replyMode}]`;
  const guidance =
    input.replyMode === 'send-back'
      ? `Reply once to the caller according to replyMode=send-back and respect the relay round limit (${input.relayRound}/${input.maxRelayRounds}).`
      : input.replyMode === 'caller-waits'
        ? `Answer directly in this turn (replyMode=caller-waits) without triggering an extra relay back; respect the round limit (${input.relayRound}/${input.maxRelayRounds}).`
        : `One-way notification (replyMode=none). Do not send a follow-up relay back.`;
  return `${header}\n${guidance}\n\n${input.text}`;
}
