import {
  CAPABILITY_LIMITS,
  SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH,
  SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH,
  isSessionTopologyDelegationStatus,
  sanitizeCapabilityIdentifier,
  sanitizeCapabilityText,
  type SessionTopologyInfo,
} from '@ai-pier/core';

const SEMANTIC_ACCENT_COLORS = new Set([
  'blue',
  'green',
  'amber',
  'red',
  'purple',
  'pink',
  'teal',
  'cyan',
  'indigo',
  'orange',
  'gray',
  'neutral',
  'emerald',
  'violet',
  'rose',
  'slate',
  'sky',
  'yellow',
]);

const SAFE_HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/;
const MAX_BADGE_LENGTH = 32;

/**
 * Validate and sanitize a topology accent color against CSS/XSS injection.
 * Allows only known semantic color names or strict 3/6-digit hex colors.
 */
export function sanitizeTopologyAccentColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (SEMANTIC_ACCENT_COLORS.has(lower)) return lower;
  if (SAFE_HEX_COLOR_PATTERN.test(trimmed)) return lower;
  return undefined;
}

/**
 * Validate and sanitize a topology badge label as short plain text.
 * Strips control characters and angle brackets to prevent HTML/XSS injection.
 */
export function sanitizeTopologyBadge(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    // Strip ASCII control characters and angle brackets.
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_BADGE_LENGTH ? cleaned.slice(0, MAX_BADGE_LENGTH) : cleaned;
}

export function sanitizeSessionTopologyInfo(info: SessionTopologyInfo): SessionTopologyInfo {
  const accentColor = sanitizeTopologyAccentColor(info.accentColor);
  const badge = sanitizeTopologyBadge(info.badge);
  const result: SessionTopologyInfo = {};
  if (typeof info.groupId === 'string' && info.groupId.trim()) result.groupId = info.groupId.trim();
  if (typeof info.groupTitle === 'string' && info.groupTitle.trim()) {
    result.groupTitle = info.groupTitle.trim();
  }
  if (Array.isArray(info.ancestorGroupIds)) {
    const ancestors = info.ancestorGroupIds
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map((id) => id.trim());
    if (ancestors.length) result.ancestorGroupIds = ancestors;
  }
  if (info.role === 'lead' || info.role === 'managed_child' || info.role === 'member') {
    result.role = info.role;
  }
  if (typeof info.isManagedChild === 'boolean') result.isManagedChild = info.isManagedChild;
  if (accentColor !== undefined) result.accentColor = accentColor;
  if (badge !== undefined) result.badge = badge;
  const parentSessionId = sanitizeCapabilityIdentifier(
    info.parentSessionId,
    CAPABILITY_LIMITS.sessionIdMaxLength,
  );
  if (parentSessionId !== undefined) result.parentSessionId = parentSessionId;
  if (isSessionTopologyDelegationStatus(info.delegationStatus)) {
    result.delegationStatus = info.delegationStatus;
  }
  const goalSummary = sanitizeCapabilityText(
    info.goalSummary,
    SESSION_TOPOLOGY_GOAL_SUMMARY_MAX_LENGTH,
  );
  if (goalSummary !== undefined) result.goalSummary = goalSummary;
  const groupSummary = sanitizeCapabilityText(
    info.groupSummary,
    SESSION_TOPOLOGY_GROUP_SUMMARY_MAX_LENGTH,
  );
  if (groupSummary !== undefined) result.groupSummary = groupSummary;
  return result;
}
