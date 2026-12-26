export const shareModes = ['read-only', 'reply'] as const;
export type ShareMode = (typeof shareModes)[number];
export const shareIdPattern = /^[A-Za-z0-9_-]{22}$/;

/** Password-protected, single-session share grant metadata (never contains password secrets). */
export interface SessionShare {
  id: string;
  sessionId: string;
  mode: ShareMode;
  expiresAt: string | null;
  createdAt: string;
}

export interface CreateSessionShareInput {
  password: string;
  mode?: ShareMode;
  /** Optional lifetime in hours; omit or pass null for no expiration. */
  ttlHours?: number | null;
}

export interface SessionShareStatus {
  available: true;
  mode: ShareMode;
  expiresAt: string | null;
}

export interface ShareLoginResult {
  token: string;
  sessionId: string;
  mode: ShareMode;
  expiresAt: string | null;
}

/** Passwordless, short-lived, single-session capability grant issued by a trusted host/admin. */
export interface SessionGrantSummary {
  grantId: string;
  sessionId: string;
  mode: ShareMode;
  subject?: string;
  expiresAt: string;
  createdAt: string;
}

export interface IssuedSessionGrant extends SessionGrantSummary {
  token: string;
}

export interface IssueSessionGrantInput {
  mode?: ShareMode;
  /** Lifetime in seconds (default 3600, min 60, max 2592000). */
  ttlSeconds?: number;
  /** Optional host-defined subject/user identifier for audit visibility. */
  subject?: string;
}
