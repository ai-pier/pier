import type { PierWebSlotContexts } from '@ai-pier/core/plugin';

export const PRESENCE_HEARTBEAT_INTERVAL_MS = 15_000;

export interface PresenceRequestHost {
  request<T>(path: string, init?: RequestInit): Promise<T>;
}

export interface PresenceEnvironment {
  isDocumentVisible(): boolean;
  hasDocumentFocus(): boolean;
  addListener(target: 'window' | 'document', event: string, fn: () => void): () => void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

function browserPresenceEnvironment(): PresenceEnvironment {
  return {
    isDocumentVisible: () =>
      typeof document !== 'undefined' && document.visibilityState === 'visible',
    hasDocumentFocus: () => typeof document !== 'undefined' && document.hasFocus(),
    addListener(target, event, fn) {
      if (target === 'window' && typeof window !== 'undefined') {
        window.addEventListener(event, fn);
        return () => window.removeEventListener(event, fn);
      }
      if (target === 'document' && typeof document !== 'undefined') {
        document.addEventListener(event, fn);
        return () => document.removeEventListener(event, fn);
      }
      return () => {};
    },
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: (handle) => window.clearInterval(handle as number),
  };
}

/**
 * Factory for `thread.top` presence slot mounts.
 * Assigns a distinct per-mount `instanceKey` (`${tabId}:${mountSeq}`) so a secondary/side
 * thread blurring or unmounting never clears the main thread's active presence in the same tab.
 */
export function createThreadPresenceSlot(
  host: PresenceRequestHost,
  tabId: string,
  env: PresenceEnvironment = browserPresenceEnvironment(),
) {
  let mountSeq = 0;

  return (
    _container: unknown,
    initialCtx: Pick<PierWebSlotContexts['thread.top'], 'session' | 'isActive'>,
  ) => {
    const instanceKey = `${tabId}:${++mountSeq}`;
    let currentCtx = initialCtx;
    let disposed = false;
    let lastSentActive = false;
    let lastSentSessionId: string | null = null;

    const isTrulyViewing = () =>
      !disposed &&
      Boolean(currentCtx.isActive) &&
      env.isDocumentVisible() &&
      env.hasDocumentFocus();

    const postPresence = (sessionId: string | null, active: boolean) => {
      lastSentActive = active;
      lastSentSessionId = active ? sessionId : null;
      void host
        .request('/api/notify/presence', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tabId: instanceKey, sessionId, active }),
          keepalive: !active,
        })
        .catch(() => {
          /* Best-effort presence heartbeat; never disrupt thread interaction. */
        });
    };

    const syncNow = (forceHeartbeat = false) => {
      if (isTrulyViewing()) {
        const sid = currentCtx.session.id;
        if (forceHeartbeat || !lastSentActive || lastSentSessionId !== sid) {
          postPresence(sid, true);
        }
      } else if (lastSentActive) {
        postPresence(null, false);
      }
    };

    const onFocusOrVisibility = () => syncNow(false);
    const onBlurOrHide = () => {
      if (lastSentActive) postPresence(null, false);
    };

    const cleanups = [
      env.addListener('window', 'focus', onFocusOrVisibility),
      env.addListener('window', 'blur', onBlurOrHide),
      env.addListener('window', 'pagehide', onBlurOrHide),
      env.addListener('document', 'visibilitychange', onFocusOrVisibility),
    ];

    syncNow(true);
    const timer = env.setInterval(() => syncNow(true), PRESENCE_HEARTBEAT_INTERVAL_MS);

    return {
      instanceKey,
      update(nextCtx: Pick<PierWebSlotContexts['thread.top'], 'session' | 'isActive'>) {
        currentCtx = nextCtx;
        syncNow(false);
      },
      dispose() {
        disposed = true;
        env.clearInterval(timer);
        for (const off of cleanups) off();
        if (lastSentActive) {
          postPresence(null, false);
        }
      },
    };
  };
}
