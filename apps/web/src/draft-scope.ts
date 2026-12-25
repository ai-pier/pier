import {
  ACCOUNT_PREFIX,
  SHARE_PREFIX,
  formatDraftAccountScope,
  isEphemeralDraftAccountScope,
  type DraftAccountIdentity,
} from './draft-schema.ts';

let activeAccountScope = '';
const beforeScopeChangeHooks = new Set<() => void>();

export function registerBeforeDraftScopeChange(hook: () => void): () => void {
  beforeScopeChangeHooks.add(hook);
  return () => {
    beforeScopeChangeHooks.delete(hook);
  };
}

export function getDraftAccountScope(): string {
  return activeAccountScope;
}

export function setDraftAccountScope(scopeOrIdentity?: string | DraftAccountIdentity | null): void {
  const next =
    typeof scopeOrIdentity === 'string'
      ? scopeOrIdentity.trim()
      : formatDraftAccountScope(scopeOrIdentity);
  if (next !== activeAccountScope) {
    for (const hook of beforeScopeChangeHooks) hook();
  }
  activeAccountScope = next;
}

export function currentBrowserShareScope(): string {
  if (typeof location === 'undefined') return '';
  return new URLSearchParams(location.hash.slice(1)).get('share') || '';
}

/**
 * Full active draft storage namespace combining share scope (`#share=<id>`)
 * and authenticated account scope. Captured at submit/send start so switching
 * accounts OR entering/leaving a share view blocks stale async callbacks.
 */
export function getDraftStorageNamespace(
  shareScope: string = currentBrowserShareScope(),
  accountScope: string = activeAccountScope,
): string {
  const share = shareScope.trim();
  if (share) return SHARE_PREFIX + encodeURIComponent(share);
  const acct = accountScope.trim();
  if (acct) return ACCOUNT_PREFIX + encodeURIComponent(acct);
  return 'default';
}

export function isUnverifiedAccountScope(
  shareScope: string = currentBrowserShareScope(),
  accountScope: string = activeAccountScope,
): boolean {
  return !shareScope.trim() && isEphemeralDraftAccountScope(accountScope);
}

export interface WorkspaceScopeTransition {
  activeScope: string;
  deferredScope?: string;
}

/**
 * Keep the current ephemeral workspace mounted when `/api/access` recovers
 * while the user still has unsaved in-memory drafts/attachments so refocus or
 * reconnect never silently wipes in-progress input.
 */
export function selectActiveWorkspaceScope(input: {
  currentMountedScope?: string;
  resolvedScope: string;
  hasUnsavedEphemeralDrafts: boolean;
}): WorkspaceScopeTransition {
  const { currentMountedScope, resolvedScope, hasUnsavedEphemeralDrafts } = input;
  if (
    currentMountedScope &&
    isEphemeralDraftAccountScope(currentMountedScope) &&
    !isEphemeralDraftAccountScope(resolvedScope) &&
    hasUnsavedEphemeralDrafts
  ) {
    return {
      activeScope: currentMountedScope,
      deferredScope: resolvedScope,
    };
  }
  return { activeScope: resolvedScope };
}
