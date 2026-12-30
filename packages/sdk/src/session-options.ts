import type {
  Agent,
  PierMcpAccess,
  ReplyImage,
  ReplySettings,
  SessionMention,
  SessionVisibility,
} from '@ai-pier/core';

export interface CreateSessionOptions {
  /** Optional short custom title; same 160-char rule as renaming. Blank restores the runtime title. */
  title?: string;
  images?: readonly ReplyImage[];
  settings?: ReplySettings;
  mentions?: readonly SessionMention[];
  pierMcp?: PierMcpAccess;
  pluginData?: Record<string, unknown>;
  /** Optional immutable server-enforced permission mode ceiling (e.g. `'read-only'`, `'plan'`, `'ask'`). */
  maxPermissionMode?: string;
  /** Optional visibility in default catalog listings (`'hidden'` is omitted unless `includeHidden: true`). */
  visibility?: SessionVisibility;
  /** Marks the session as temporary/ephemeral. */
  ephemeral?: boolean;
  /** Optional delegated principal ID for restricted read-only access (admin only on create). */
  delegatedOwnerId?: string;
  /** Trusted calling session whose effective permission tier is inherited (CLI/MCP identity). */
  callerSessionId?: string;
  /** Supervising coordinator session for delegated children. */
  supervisorSessionId?: string;
  /** Durable public ID of the source session this creation is derived from (lineage). */
  sourceSessionId?: string;
  /** How the new session relates to the source: runtime switch or ordinary creation. */
  lineageKind?: 'fork' | 'switch-runtime';
}

export interface ForkSessionOptions {
  text?: string;
  images?: readonly ReplyImage[];
  settings?: ReplySettings;
  /** Marks settings.model as explicitly supplied by the caller rather than inherited from source. */
  explicitModel?: boolean;
  mentions?: readonly SessionMention[];
  pierMcp?: PierMcpAccess;
  /** Target runtime/agent (cross-runtime switch if different) and optional boundCwd override. */
  agent?: Agent;
  cwd?: string;
  /** Optional immutable server-enforced permission mode ceiling for the forked session. */
  maxPermissionMode?: string;
  /** Optional visibility in default catalog listings (`'hidden'` is omitted unless `includeHidden: true`). */
  visibility?: SessionVisibility;
  /** Marks the forked session as temporary/ephemeral. */
  ephemeral?: boolean;
  /** Optional delegated principal ID (admin, or self for read-only fork). */
  delegatedOwnerId?: string;
  signal?: AbortSignal;
}
