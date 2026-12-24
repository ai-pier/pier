import { useSyncExternalStore } from 'react';
import type { LanExposureStatus } from '@ai-pier/core';
import { ANDROID_BRAND_GUIDES, IN_APP_BROWSER } from '../../mobile-ca-guides.ts';
import { isStandaloneShowcase, shareInUrl } from './environment.ts';

export type PwaInstallTarget = 'local' | 'phone';

export type PwaInstallStatus =
  | 'unavailable'
  | 'installed'
  | 'prompt-ready'
  | 'manual'
  | 'cert-untrusted'
  | 'insecure';

export type PwaBrowserInstallHint = 'safari-macos' | 'safari-ios' | 'chromium-or-other';

export type PwaClientPlatform = 'macos' | 'windows' | 'ios' | 'android' | 'linux';

export { ANDROID_BRAND_GUIDES };
export type AndroidBrand = (typeof ANDROID_BRAND_GUIDES)[number]['id'];

export function detectAndroidBrand(userAgent: string): AndroidBrand {
  return ANDROID_BRAND_GUIDES.find((guide) => guide.pattern.test(userAgent))?.id ?? 'stock';
}

export function getAndroidBrandGuide(brand: AndroidBrand) {
  return ANDROID_BRAND_GUIDES.find((guide) => guide.id === brand)!;
}

export type MobileBrowserKind = 'in-app' | 'ios' | 'chrome' | 'edge' | 'other';

export function detectMobileBrowser(
  userAgent: string,
  platform = '',
  maxTouchPoints = 0,
): MobileBrowserKind {
  if (IN_APP_BROWSER.test(userAgent)) return 'in-app';
  const os = detectClientPlatform(userAgent, platform, maxTouchPoints);
  if (os === 'ios') return 'ios';
  if (os !== 'android') return 'other';
  if (/EdgA?\//i.test(userAgent)) return 'edge';
  if (
    /MiuiBrowser|HuaweiBrowser|HeyTapBrowser|OppoBrowser|VivoBrowser|SamsungBrowser|UCBrowser|QQBrowser|Baidu|Quark|Firefox|OPR\//i.test(
      userAgent,
    )
  )
    return 'other';
  return /Chrome\//i.test(userAgent) ? 'chrome' : 'other';
}

export interface PwaInstallSnapshot {
  readonly androidBrand?: AndroidBrand;
  readonly mobileBrowser?: MobileBrowserKind;
  readonly justTrustedCert?: boolean;
  readonly status: PwaInstallStatus;
  readonly certUntrusted?: boolean;
  readonly browserHint: PwaBrowserInstallHint;
  readonly clientPlatform: PwaClientPlatform;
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
  clientPlatform: 'macos',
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

export function detectClientPlatform(
  userAgent: string,
  platform = '',
  maxTouchPoints = 0,
): PwaClientPlatform {
  if (/iPhone|iPad|iPod/i.test(userAgent) || (/Mac/i.test(platform) && maxTouchPoints > 1)) {
    return 'ios';
  }
  if (/Android|HarmonyOS/i.test(userAgent)) return 'android';
  if (/Windows|Win32|Win64|WOW64/i.test(userAgent) || /Win/i.test(platform)) return 'windows';
  if (/Macintosh|Mac OS X/i.test(userAgent) || /Mac/i.test(platform)) return 'macos';
  return 'linux';
}

export type LanCaGuideStatus = 'loading' | 'managed' | 'external' | 'unknown';

const DEFAULT_CA_FILENAME = 'ai-pier-root-ca.crt';
const SAFE_CA_FILENAME_RE = /^[A-Za-z0-9._-]{1,120}$/;

export function getLanCaDesktopFilename(
  caFingerprint?: string,
  baseFilename = DEFAULT_CA_FILENAME,
): string {
  const safeBase = SAFE_CA_FILENAME_RE.test(baseFilename) ? baseFilename : DEFAULT_CA_FILENAME;
  const tag = caFingerprint
    ?.replace(/[^0-9a-f]/gi, '')
    .slice(0, 8)
    .toLowerCase();
  if (tag?.length !== 8) return safeBase;
  return safeBase.endsWith('.crt') ? `${safeBase.slice(0, -4)}-${tag}.crt` : `${safeBase}-${tag}`;
}

/**
 * Return a single copy-and-run command that imports and trusts the downloaded
 * Local Root CA for desktop OSes (macOS, Windows PowerShell, Linux), or `null`
 * for mobile platforms that require system UI profile/certificate installation.
 */
export function getLanCaTrustCommand(
  platform: PwaClientPlatform,
  filename = DEFAULT_CA_FILENAME,
  locale: 'zh' | 'en' = 'zh',
): string | null {
  const safeName = SAFE_CA_FILENAME_RE.test(filename) ? filename : DEFAULT_CA_FILENAME;
  if (platform === 'macos') {
    const ok =
      locale === 'zh'
        ? '✓ 证书已安装成功，请按 ⌘Q 彻底退出并重开浏览器'
        : '✓ Certificate trusted. Quit (Cmd+Q) and reopen your browser.';
    return `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/Downloads/${safeName} && echo '${ok}'`;
  }
  if (platform === 'windows') {
    const ok =
      locale === 'zh'
        ? '✓ 证书已安装成功，请彻底退出并重开浏览器'
        : '✓ Certificate trusted. Quit and reopen your browser.';
    return `Import-Certificate -FilePath "$HOME\\Downloads\\${safeName}" -CertStoreLocation Cert:\\LocalMachine\\Root; if ($?) { Write-Host '${ok}' }`;
  }
  if (platform === 'linux') {
    const ok =
      locale === 'zh'
        ? '✓ 证书已安装成功，请彻底重启浏览器'
        : '✓ Certificate trusted. Restart your browser.';
    return `sudo install -m 0644 ~/Downloads/${safeName} /usr/local/share/ca-certificates/${safeName} && sudo update-ca-certificates && echo '${ok}'`;
  }
  return null;
}

function normalizeOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

/**
 * Determine whether the current HTTPS page is served by Pier's active built-in
 * managed LAN HTTPS listener. Prevents guiding users to install Pier's Root CA
 * when they are visiting an unrelated external reverse proxy (nginx / Caddy) or
 * when built-in LAN HTTPS is inactive / using a custom external certificate.
 */
export function resolveLanCaStatus(input: {
  loading?: boolean;
  error?: boolean;
  lanExposure?: LanExposureStatus;
  currentOrigin?: string;
}): LanCaGuideStatus {
  if (input.loading) return 'loading';
  if (input.error) return 'unknown';
  const lan = input.lanExposure;
  if (!lan) return 'unknown';
  if (!lan.active || !lan.caAvailable) return 'external';
  const current = normalizeOrigin(input.currentOrigin);
  const managed = normalizeOrigin(lan.origin);
  if (!current || !managed || current !== managed) return 'external';
  return 'managed';
}

const TLS_CERT_SW_ERROR_PATTERN =
  /(?:ssl|tls)\s+certificate|certificate\s+(?:error|invalid|untrusted|verify|authority|expired|not\s+yet\s+valid|unknown)|self[- ]signed\s+certificate|untrusted\s+(?:root\s+)?certificate|\berr_cert(?:_[a-z0-9_]+)?\b|\bcert_authority_invalid\b|\bsec_error_(?:unknown_issuer|untrusted_issuer|untrusted_cert|expired_certificate|bad_cert_domain|self_signed)\b|证书(?:错误|无效|不受信任|不被信任|未受信任|已过期|签发)/i;

/**
 * Identify Service Worker registration failures caused specifically by an untrusted /
 * self-signed HTTPS TLS certificate (e.g. Chromium's `An SSL certificate error occurred`).
 * Strictly gated on `https:` and strips URLs before matching so hostnames like
 * `ssl.example.test`, private-browsing errors, or TLS version mismatches never false-positive.
 */
export function isTlsCertificateSwError(error: unknown, protocol: string): boolean {
  if (protocol !== 'https:') return false;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown };
  const rawMessage = typeof candidate.message === 'string' ? candidate.message : String(error);
  const sanitized = rawMessage.replace(/https?:\/\/\S+/gi, ' ');
  return TLS_CERT_SW_ERROR_PATTERN.test(sanitized);
}

export function derivePwaInstallState(input: {
  hasManifest: boolean;
  isShowcase: boolean;
  isSecureContext: boolean;
  isHttps?: boolean;
  certUntrusted?: boolean;
  isStandalone: boolean;
  appInstalled: boolean;
  hasDeferredPrompt: boolean;
  prompting: boolean;
  lastOutcome: 'accepted' | 'dismissed' | null;
  browserHint: PwaBrowserInstallHint;
  clientPlatform?: PwaClientPlatform;
}): PwaInstallSnapshot {
  const clientPlatform = input.clientPlatform ?? 'macos';
  if (input.isShowcase || !input.hasManifest) {
    return {
      status: 'unavailable',
      browserHint: input.browserHint,
      clientPlatform,
      prompting: false,
      lastOutcome: null,
    };
  }
  if (input.isStandalone || input.appInstalled) {
    return {
      status: 'installed',
      browserHint: input.browserHint,
      clientPlatform,
      prompting: false,
      lastOutcome: input.lastOutcome,
    };
  }
  if (!input.isSecureContext) {
    return {
      status: 'insecure',
      browserHint: input.browserHint,
      clientPlatform,
      prompting: false,
      lastOutcome: input.lastOutcome,
    };
  }
  if (input.isHttps && input.certUntrusted) {
    return {
      status: 'cert-untrusted',
      browserHint: input.browserHint,
      clientPlatform,
      prompting: false,
      lastOutcome: input.lastOutcome,
    };
  }
  return {
    status: input.hasDeferredPrompt ? 'prompt-ready' : 'manual',
    browserHint: input.browserHint,
    clientPlatform,
    prompting: input.prompting,
    lastOutcome: input.lastOutcome,
  };
}

let initialized = false;
let deferredPrompt: BeforeInstallPromptEventLike | null = null;
let appInstalled = false;
let certUntrusted = false;
let justTrustedCert = false;

let prompting = false;
let lastOutcome: 'accepted' | 'dismissed' | null = null;
let snapshot: PwaInstallSnapshot = UNAVAILABLE_SNAPSHOT;
const listeners = new Set<() => void>();

const CERT_PENDING_KEY = 'ai-pier.pwa.cert-untrusted';

// Private browsing and storage quotas must not affect the live TLS warning.
function certTrustMarker(action: 'read' | 'set' | 'clear') {
  try {
    if (action === 'read') return localStorage.getItem(CERT_PENDING_KEY) === '1';
    if (action === 'set') localStorage.setItem(CERT_PENDING_KEY, '1');
    else localStorage.removeItem(CERT_PENDING_KEY);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
  return false;
}

export function dismissTrustedCert() {
  certTrustMarker('clear');
  justTrustedCert = false;
  recomputeSnapshot();
}

export function consumeInstallUrlIntent(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof location === 'undefined' ||
    typeof history === 'undefined' ||
    shareInUrl() ||
    new URLSearchParams(location.search).get('install') !== '1'
  )
    return false;
  const cleanUrl = new URL(location.href);
  cleanUrl.searchParams.delete('install');
  history.replaceState(history.state, '', cleanUrl);
  return true;
}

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

function readClientPlatform(): PwaClientPlatform {
  if (typeof navigator === 'undefined') return 'macos';
  return detectClientPlatform(
    navigator.userAgent ?? '',
    navigator.platform ?? '',
    navigator.maxTouchPoints ?? 0,
  );
}

function recomputeSnapshot() {
  const hasManifest = Boolean(readManifestHref());
  const isShowcase = typeof document !== 'undefined' && isStandaloneShowcase();
  const isSecureContext = typeof window !== 'undefined' && window.isSecureContext !== false;
  const isHttps = typeof location !== 'undefined' && location.protocol === 'https:';
  const next = derivePwaInstallState({
    hasManifest,
    isShowcase,
    isSecureContext,
    isHttps,
    certUntrusted,
    isStandalone: isRunningStandalone(),
    appInstalled,
    hasDeferredPrompt: deferredPrompt !== null,
    prompting,
    lastOutcome,
    browserHint: readBrowserHint(),
    clientPlatform: readClientPlatform(),
  });
  if (next.status === 'cert-untrusted' && snapshot.status !== next.status) certTrustMarker('set');
  if (next.status === 'installed' && (snapshot.status !== 'installed' || justTrustedCert)) {
    certTrustMarker('clear');
    justTrustedCert = false;
  }
  if (
    justTrustedCert === snapshot.justTrustedCert &&
    certUntrusted === snapshot.certUntrusted &&
    next.status === snapshot.status &&
    next.browserHint === snapshot.browserHint &&
    next.clientPlatform === snapshot.clientPlatform &&
    next.prompting === snapshot.prompting &&
    next.lastOutcome === snapshot.lastOutcome
  ) {
    return;
  }
  snapshot = Object.freeze({
    ...next,
    certUntrusted,
    justTrustedCert,
    androidBrand: detectAndroidBrand(navigator.userAgent),
    mobileBrowser: detectMobileBrowser(
      navigator.userAgent,
      navigator.platform,
      navigator.maxTouchPoints,
    ),
  });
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
      .then(() => {
        certUntrusted = false;
        justTrustedCert = location.protocol === 'https:' && certTrustMarker('read');
        recomputeSnapshot();
      })
      .catch((error: unknown) => {
        if (isTlsCertificateSwError(error, location.protocol)) {
          certUntrusted = true;
          recomputeSnapshot();
        }
      });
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
