/**
 * Lightweight leaf contracts shared by `pier mcp`, CLI subcommands, and agent tool
 * schemas without pulling in the full `@ai-pier/core` barrel (markdown parsers,
 * timeline projections, cron parsers, etc.).
 */
export { PierError } from './error.ts';
export { agentIdPattern } from './agent-id.ts';
export {
  pierMcpAccessModes,
  pierMcpToolsModes,
  type PierMcpAccess,
  type PierMcpToolsMode,
} from './adapter.ts';
export { replyImageLimits, serviceTierIdPattern, type ReplyImage } from './replies.ts';
export { disallowedToolNamePattern, disallowedToolsLimits } from './tool-policy.ts';
export const peerMessageReplyModes = ['send-back', 'caller-waits', 'none'] as const;
export type PeerMessageReplyMode = (typeof peerMessageReplyModes)[number];
export const peerSessionIdPattern =
  /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,199}|[a-z][a-z0-9_-]{0,31}:[A-Za-z0-9][A-Za-z0-9._-]{0,159})$/;
export { logicalTargetPattern, sessionGroupIdPattern } from './session-groups.ts';
export {
  providerIdPattern,
  providerRemoteCompactionModes,
  providerWireApis,
  trustDomains,
} from './providers.ts';
export const sessionMentionModes = ['auto', 'reference', 'summary'] as const;
export type SessionMentionMode = (typeof sessionMentionModes)[number];
export const sessionMentionLimits = {
  count: 8,
  titleChars: 120,
  deviceNameChars: 128,
  cwdChars: 1024,
  summaryChars: 300,
  promptFallbackChars: 160,
} as const;
export { shareIdPattern, shareModes } from './session-share.ts';
export { sessionSearchScopes } from './session-search.ts';

export const sessionWaitTargets = ['idle', 'turn_end', 'approval', 'any_change'] as const;
export type SessionWaitUntil = (typeof sessionWaitTargets)[number];

/** Text budgets count UTF-16 code units and never split a surrogate pair. */
export const conversationLimits = {
  defaultTurns: 2,
  maxTurns: 10,
  defaultMatches: 10,
  maxMatches: 50,
  messagesPerExchange: 12,
  charactersPerExchange: 3200,
  charactersPerMessage: 1400,
  charactersPerStep: 320,
} as const;

export const collaborationFilters = ['enabled', 'none'] as const;
export type CollaborationFilter = (typeof collaborationFilters)[number];
