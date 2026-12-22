import { useSyncExternalStore } from 'react';
import { isStandaloneShowcase, shareInUrl } from './environment.ts';

export type PwaInstallStatus = 'unavailable' | 'installed' | 'prompt-ready' | 'manual' | 'insecure';

export type PwaBrowserInstallHint = 'safari-macos' | 'safari-ios' | 'chromium-or-other';

export interface PwaInstallSnapshot {
  readonly status: PwaInstallStatus;
  readonly browserHint: PwaBrowserInstallHint;
  readonly prompting: boolean;
  readonly lastOutcome: 'accepted' | 'dismissed' | null;
}

export interface PwaInstallController extends PwaInstallSnapshot {
  install(): Promise<'accepted' | 'dismissed' | 'unavailable'>;
}

export interface BeforeInstallPromptEventLike extends Event {
  readonly platforms?: readonly string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
  prompt(): Promise<void>;
}

interface LaunchParamsLike {
  readonly targetURL?: string;
}

interface LaunchQueueLike {
  setConsumer(consumer: (params: LaunchParamsLike) => void): void;
}

interface SwRegistrationTarget {
  readonly scriptUrl: string;
  readonly scope: string;
}

const STANDALONE_MEDIA_QUERIES = [
  '(display-mode: standalone)',
  '(display-mode: window-controls-overlay)',
  '(display-mode: minimal-ui)',
] as const;

const UNAVAILABLE_SNAPSHOT: PwaInstallSnapshot = Object.freeze({
  status: 'unavailable',
  browserHint: 'chromium-or-other',
  prompting: false,
  lastOutcome: null,
});

/**
 * Resolve the same-origin Service Worker script URL and scope beside `<link rel="manifest">`,
 * supporting both root (`/`) and subpath (`/pier-hub/`) deployments.
 */
export function resolveSwRegistrationTarget(
  manifestHref: string | null | undefined,
  pageHref: string,
): SwRegistrationTarget | null {
  if (!manifestHref) return null;
  let pageUrl: URL;
  let manifestUrl: URL;
  try {
    pageUrl = new URL(pageHref);
    manifestUrl = new URL(manifestHref, pageUrl);
  } catch {
    return null;
  }
  if (manifestUrl.protocol !== 'http:' && manifestUrl.protocol !== 'https:') return null;
  if (manifestUrl.origin !== pageUrl.origin) return null;
  const scriptUrl = new URL('sw.js', manifestUrl).href;
  const scope = new URL('./', manifestUrl).pathname;
  return { scriptUrl, scope };
}

/**
 * Resolve an OS/desktop PWA `launchQueue` target URL into an in-place SPA navigation href.
 * Returns `null` when the launch should leave the active session untouched (bare start URL,
 * identical URL, out-of-scope URL, or guest `#share=` view).
 */
export function resolveLaunchNavigation(
  targetHref: string | null | undefined,
  currentHref: string,
  scopeHref: string,
): string | null {
  if (!targetHref) return null;
  let targetUrl: URL;
  let currentUrl: URL;
  let scopeUrl: URL;
  try {
    scopeUrl = new URL(scopeHref);
    currentUrl = new URL(currentHref);
    targetUrl = new URL(targetHref, scopeUrl);
  } catch {
    return null;
  }
  if (targetUrl.origin !== scopeUrl.origin || currentUrl.origin !== scopeUrl.origin) return null;
  const currentHash = new URLSearchParams(currentUrl.hash.slice(1));
  const targetHash = new URLSearchParams(targetUrl.hash.slice(1));
  if (currentHash.get('share') || targetHash.get('share')) return null;

  const basePath = scopeUrl.pathname.endsWith('/') ? scopeUrl.pathname : scopeUrl.pathname + '/';
  const trimmedBase = basePath.length > 1 ? basePath.slice(0, -1) : basePath;
  const isMainPath =
    targetUrl.pathname === basePath ||
    targetUrl.pathname === basePath + 'index.html' ||
    targetUrl.pathname === trimmedBase;
  if (!isMainPath) return null;

  const view = targetUrl.searchParams.get('view');
  const hasExplicitHashIntent =
    Boolean(targetHash.get('session')) ||
    targetHash.get('compose') === '1' ||
    Boolean(targetHash.get('invite')) ||
    Boolean(targetHash.get('token'));

  if (!view && !hasExplicitHashIntent) return null;

  const nextUrl = new URL(basePath, scopeUrl);
  if (view && view !== 'console') nextUrl.searchParams.set('view', view);
  if (hasExplicitHashIntent) {
    nextUrl.hash = targetHash.toString();
  } else if (currentUrl.hash) {
    nextUrl.hash = currentUrl.hash;
  }
  if (nextUrl.href === currentUrl.href) return null;
  return nextUrl.href;
}

export function detectBrowserInstallHint(
  userAgent: string,
  platform = '',
  maxTouchPoints = 0,
): PwaBrowserInstallHint {
  const isChromiumOrOther =
    /Chrome|Chromium|CriOS|Edg|EdgA|EdgiOS|OPR|OPT|Firefox|FxiOS|Brave|Vivaldi/i.test(userAgent);
  const isSafari = /Safari\//i.test(userAgent) && !isChromiumOrOther;
  if (!isSafari) return 'chromium-or-other';
  const isIos =
    /iPhone|iPad|iPod/i.test(userAgent) || (/Mac/i.test(platform) && maxTouchPoints > 1);
  return isIos ? 'safari-ios' : 'safari-macos';
}

export function derivePwaInstallState(input: {
  hasManifest: boolean;
  isShowcase: boolean;
  isSecureContext: boolean;
  isStandalone: boolean;
  appInstalled: boolean;
  hasDeferredPrompt: boolean;
  prompting: boolean;
  lastOutcome: 'accepted' | 'dismissed' | null;
  browserHint: PwaBrowserInstallHint;
}): PwaInstallSnapshot {
  if (input.isShowcase || !input.hasManifest) {
    return {
      status: 'unavailable',
      browserHint: input.browserHint,
      prompting: false,
      lastOutcome: null,
    };
  }
  if (input.isStandalone || input.appInstalled) {
    return {
      status: 'installed',
      browserHint: input.browserHint,
      prompting: false,
      lastOutcome: input.lastOutcome,
    };
  }
  if (!input.isSecureContext) {
    return {
      status: 'insecure',
      browserHint: input.browserHint,
      prompting: false,
      lastOutcome: input.lastOutcome,
    };
  }
  return {
    status: input.hasDeferredPrompt ? 'prompt-ready' : 'manual',
    browserHint: input.browserHint,
    prompting: input.prompting,
    lastOutcome: input.lastOutcome,
  };
}

let initialized = false;
let deferredPrompt: BeforeInstallPromptEventLike | null = null;
let appInstalled = false;
let prompting = false;
let lastOutcome: 'accepted' | 'dismissed' | null = null;
let snapshot: PwaInstallSnapshot = UNAVAILABLE_SNAPSHOT;
const listeners = new Set<() => void>();

function readManifestHref(): string | null {
  if (typeof document === 'undefined') return null;
  return (
    document.querySelector<HTMLLinkElement>('link[rel="manifest"]')?.getAttribute('href') ?? null
  );
}

function isRunningStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  if (
    typeof navigator !== 'undefined' &&
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  ) {
    return true;
  }
  return STANDALONE_MEDIA_QUERIES.some((query) => window.matchMedia?.(query).matches === true);
}

function readBrowserHint(): PwaBrowserInstallHint {
  if (typeof navigator === 'undefined') return 'chromium-or-other';
  return detectBrowserInstallHint(
    navigator.userAgent ?? '',
    navigator.platform ?? '',
    navigator.maxTouchPoints ?? 0,
  );
}

function recomputeSnapshot() {
  const hasManifest = Boolean(readManifestHref());
  const isShowcase = typeof document !== 'undefined' && isStandaloneShowcase();
  const isSecureContext = typeof window !== 'undefined' && window.isSecureContext !== false;
  const next = derivePwaInstallState({
    hasManifest,
    isShowcase,
    isSecureContext,
    isStandalone: isRunningStandalone(),
    appInstalled,
    hasDeferredPrompt: deferredPrompt !== null,
    prompting,
    lastOutcome,
    browserHint: readBrowserHint(),
  });
  if (
    next.status === snapshot.status &&
    next.browserHint === snapshot.browserHint &&
    next.prompting === snapshot.prompting &&
    next.lastOutcome === snapshot.lastOutcome
  ) {
    return;
  }
  snapshot = Object.freeze(next);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): PwaInstallSnapshot {
  return snapshot;
}

function isBeforeInstallPromptEvent(event: Event): event is BeforeInstallPromptEventLike {
  const candidate = event as Partial<BeforeInstallPromptEventLike>;
  return (
    typeof candidate.prompt === 'function' &&
    typeof (candidate.userChoice as PromiseLike<unknown> | undefined)?.then === 'function'
  );
}

function attachLaunchQueueConsumer(scopeHref: string) {
  const win = window as Window & { launchQueue?: LaunchQueueLike };
  if (!win.launchQueue || typeof win.launchQueue.setConsumer !== 'function') return;
  win.launchQueue.setConsumer((params) => {
    if (shareInUrl()) return;
    const nextHref = resolveLaunchNavigation(params?.targetURL, location.href, scopeHref);
    if (!nextHref) return;
    const oldURL = location.href;
    const nextState =
      new URL(nextHref).searchParams.get('view') === 'settings' ? { fromWorkspace: true } : null;
    history.pushState(nextState, '', nextHref);
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: nextHref }));
  });
}

function scheduleServiceWorkerRegistration(manifestHref: string) {
  if (window.isSecureContext === false || !('serviceWorker' in navigator)) return;
  const target = resolveSwRegistrationTarget(manifestHref, location.href);
  if (!target) return;
  const register = () => {
    void navigator.serviceWorker
      .register(target.scriptUrl, { scope: target.scope, updateViaCache: 'none' })
      .catch(() => undefined);
  };
  if (document.readyState === 'complete') {
    register();
  } else {
    window.addEventListener('load', register, { once: true });
  }
}

/**
 * Initialize desktop/mobile PWA lifecycle on the main Pier workbench:
 * 1. Capture `beforeinstallprompt` early (before React mounts) and track `appinstalled` / `display-mode`.
 * 2. Register `sw.js` automatically after load (independent of optional notify plugins).
 * 3. Attach `window.launchQueue` consumer for `launch_handler: focus-existing` desktop shortcuts.
 *
 * No-ops on showcase demos, `/examples/`, `/vue/`, guest `#share=` links, or hosts without a manifest.
 */
export function initPwaRuntime(): void {
  if (initialized || typeof window === 'undefined' || typeof document === 'undefined') return;
  initialized = true;
  if (isStandaloneShowcase() || shareInUrl()) {
    recomputeSnapshot();
    return;
  }
  const manifestHref = readManifestHref();
  if (!manifestHref) {
    recomputeSnapshot();
    return;
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    if (shareInUrl() || !isBeforeInstallPromptEvent(event)) return;
    event.preventDefault();
    deferredPrompt = event;
    recomputeSnapshot();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    appInstalled = true;
    prompting = false;
    lastOutcome = 'accepted';
    recomputeSnapshot();
  });

  for (const query of STANDALONE_MEDIA_QUERIES) {
    window.matchMedia?.(query)?.addEventListener?.('change', recomputeSnapshot);
  }

  const target = resolveSwRegistrationTarget(manifestHref, location.href);
  if (target) {
    const scopeHref = new URL(target.scope, location.href).href;
    attachLaunchQueueConsumer(scopeHref);
  }

  scheduleServiceWorkerRegistration(manifestHref);
  recomputeSnapshot();
}

export async function triggerPwaInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (!deferredPrompt || prompting) return 'unavailable';
  const promptEvent = deferredPrompt;
  deferredPrompt = null;
  prompting = true;
  recomputeSnapshot();
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    const outcome = choice?.outcome === 'accepted' ? 'accepted' : 'dismissed';
    lastOutcome = outcome;
    if (outcome === 'accepted') appInstalled = true;
    return outcome;
  } catch {
    return 'unavailable';
  } finally {
    prompting = false;
    recomputeSnapshot();
  }
}

const NOOP_INSTALL = async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => 'unavailable';

export function usePwaInstall(options?: { disabled?: boolean }): PwaInstallController {
  const current = useSyncExternalStore(subscribe, getSnapshot, () => UNAVAILABLE_SNAPSHOT);
  if (options?.disabled) {
    return {
      ...UNAVAILABLE_SNAPSHOT,
      install: NOOP_INSTALL,
    };
  }
  return {
    ...current,
    install: triggerPwaInstall,
  };
}
