/**
 * Local UI preference isolation helpers for Matters.
 *
 * Clearly separates browser-local view preferences (pinned matters, expand/collapse
 * disclosure state) from authoritative server business facts (`sortOrder`, bindings,
 * archive state, policy) by scoping storage keys to workspace + principal.
 */

export interface MatterPreferenceScope {
  workspaceId?: string;
  principalId?: string;
}

function normalizeScopeToken(value?: string): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Derive a workspace + principal scoped localStorage key for a Matters UI preference.
 * Falls back to the legacy base key only for the default local single-user workspace.
 */
export function scopedMatterPreferenceKey(baseKey: string, scope?: MatterPreferenceScope): string {
  const workspaceId = normalizeScopeToken(scope?.workspaceId);
  const principalId = normalizeScopeToken(scope?.principalId);
  const isDefaultLocal = !workspaceId && (!principalId || principalId === 'admin');
  if (isDefaultLocal) return baseKey;
  const segment = workspaceId
    ? `${encodeURIComponent(workspaceId)}:${encodeURIComponent(principalId || 'admin')}`
    : encodeURIComponent(principalId);
  return `${baseKey}::${segment}`;
}

/**
 * Reconcile locally pinned matter IDs against the authoritative active matter set
 * from the server without mutating server-side `sortOrder`.
 */
export function reconcileLocalPinnedMatterIds(
  pinnedIds: readonly string[],
  activeMatterIds: ReadonlySet<string>,
): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const id of pinnedIds) {
    if (!id || seen.has(id) || !activeMatterIds.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  return next;
}
