export type SessionTopologyRole = 'lead' | 'managed_child' | 'member';

export interface SessionTopologyInfo {
  groupId?: string;
  groupTitle?: string;
  ancestorGroupIds?: readonly string[];
  role?: SessionTopologyRole;
  isManagedChild?: boolean;
  /** Optional sanitized semantic accent color name or hex color for visual labeling. */
  accentColor?: string;
  /** Optional short plain-text badge label (max 32 chars). */
  badge?: string;
}

export type SessionTopologyEmptyReason = 'no_provider' | 'empty';

/** Read-only session topology projection returned by `GET /api/sessions/topology`. */
export interface SessionTopologyResponse {
  /** True when at least one topology provider is active for this workspace. */
  available: boolean;
  /** True when one or more topology providers are registered on the daemon. */
  hasProvider: boolean;
  /** Number of registered session topology providers. */
  providerCount: number;
  /** Distinguishes missing topology capability from an active provider with no grouped sessions. */
  reason?: SessionTopologyEmptyReason;
  /** Sanitized topology entries keyed by visible session ID. */
  items: Record<string, SessionTopologyInfo>;
}

/** Per-principal, per-plugin JSON state document returned by `GET/PUT /api/plugins/:id/state`. */
export interface PluginStateRecord<T = Record<string, unknown>> {
  state: T | null;
  updatedAt: string | null;
  revision?: number;
}
