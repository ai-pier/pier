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
 * App-wide Pier presence heartbeat bound to the Notify web plugin lifecycle (`register` / `dispose`).
 * Reports `active: true` whenever this browser tab is visible and focused on any Pier page
 * (Home, Matters, Settings, or any session thread), and immediately sends `active: false` on blur/hide/unload.
 */
export function createAppPresenceTracker(
  host: PresenceRequestHost,
  tabId: string,
  env: PresenceEnvironment = browserPresenceEnvironment(),
) {
  let disposed = false;
  let lastSentActive = false;

  const isWorkingInPier = () => !disposed && env.isDocumentVisible() && env.hasDocumentFocus();

  const postPresence = (active: boolean) => {
    lastSentActive = active;
    void host
      .request('/api/notify/presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabId, active }),
        keepalive: !active,
      })
      .catch(() => {
        /* Best-effort presence heartbeat; never disrupt Pier interaction. */
      });
  };

  const syncNow = (forceHeartbeat = false) => {
    if (isWorkingInPier()) {
      if (forceHeartbeat || !lastSentActive) {
        postPresence(true);
      }
    } else if (lastSentActive) {
      postPresence(false);
    }
  };

  const onFocusOrVisibility = () => syncNow(false);
  const onBlurOrHide = () => {
    if (lastSentActive) postPresence(false);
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
    tabId,
    syncNow,
    dispose() {
      disposed = true;
      env.clearInterval(timer);
      for (const off of cleanups) off();
      if (lastSentActive) {
        postPresence(false);
      }
    },
  };
}
