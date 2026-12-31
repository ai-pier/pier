import { lazy, type LazyExoticComponent } from 'react';
import { PierClientError } from '@ai-pier/sdk';
import { flushPendingDrafts, hasUnsavedEphemeralDrafts } from './environment.ts';

export const WEB_BUILD_META_NAME = 'pier-web-build';
export const CHUNK_RELOAD_GUARD_KEY = 'ai-pier.chunk-reload-guard';
export const DEFAULT_RELOAD_TIMEOUT_MS = 2_500;
export const MAX_RELOAD_ATTEMPTS_PER_BUILD = 2;

const BUILD_ID_PATTERN = /^[A-Za-z0-9._-]{4,64}$/;
const META_TAG_PATTERN = /<meta\b[^>]*>/gi;
const META_NAME_ATTR_PATTERN = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const META_CONTENT_ATTR_PATTERN = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const ENTRY_SCRIPT_PATTERN = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
const MAIN_ASSET_PATTERN = /assets\/(main-[A-Za-z0-9._-]+\.js)(?:[?#]|$)/i;

// Exact browser dynamic-import TypeError prefixes (Chromium, Safari/WebKit, Firefox)
// plus explicit bundler chunk-load failure prefixes. Never matches ordinary app Errors.
const BROWSER_IMPORT_TYPE_ERROR_PATTERNS: readonly RegExp[] = [
  /^Failed to fetch dynamically imported module(?::|\s|$)/i,
  /^Importing a module script failed\.?$/i,
  /^Failed to load module script\b/i,
  /^error loading dynamically imported module(?::|\s|$)/i,
];
const EXPLICIT_CHUNK_MESSAGE_PATTERN =
  /^(?:Loading (?:CSS )?chunk [^\s]+ failed|Unable to preload CSS)\b/i;

export type ChunkRecoveryErrorKind = 'stale-build' | 'chunk-load';

export class ChunkStaleError extends Error {
  readonly kind: ChunkRecoveryErrorKind;
  readonly currentBuildId?: string;
  readonly latestBuildId?: string;
  readonly hasUnsavedDrafts: boolean;
  readonly cause?: unknown;

  constructor(
    kind: ChunkRecoveryErrorKind,
    message: string,
    options?: {
      currentBuildId?: string;
      latestBuildId?: string;
      hasUnsavedDrafts?: boolean;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = 'ChunkStaleError';
    this.kind = kind;
    this.currentBuildId = options?.currentBuildId;
    this.latestBuildId = options?.latestBuildId;
    this.hasUnsavedDrafts = options?.hasUnsavedDrafts === true;
    this.cause = options?.cause;
  }
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface ReloadGuardOptions {
  storage?: StorageLike | null;
}

export interface ChunkRecoveryOptions extends ReloadGuardOptions {
  allowAutoReload?: boolean;
  indexUrl?: string;
  currentBuildId?: string;
  fetchImpl?: typeof fetch;
  reload?: () => void;
  reloadTimeoutMs?: number;
  hasUnsavedDrafts?: () => boolean;
  flushDrafts?: () => void;
}

/** Extract `<meta name="pier-web-build">` or fallback `main-<hash>.js` from HTML. */
export function extractWebBuildIdFromHtml(html: string): string | undefined {
  META_TAG_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = META_TAG_PATTERN.exec(html)) !== null) {
    const tag = match[0];
    const nameMatch = META_NAME_ATTR_PATTERN.exec(tag);
    const name = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? '').trim().toLowerCase();
    if (name !== WEB_BUILD_META_NAME) continue;
    const contentMatch = META_CONTENT_ATTR_PATTERN.exec(tag);
    const content = (contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? '').trim();
    if (BUILD_ID_PATTERN.test(content)) return content;
  }
  ENTRY_SCRIPT_PATTERN.lastIndex = 0;
  while ((match = ENTRY_SCRIPT_PATTERN.exec(html)) !== null) {
    const src = match[1] ?? match[2] ?? '';
    const assetMatch = MAIN_ASSET_PATTERN.exec(src);
    if (assetMatch?.[1]) return assetMatch[1];
  }
  return undefined;
}

/** Read the active page's Web build fingerprint from the live DOM. */
export function readCurrentWebBuildId(doc?: Document): string | undefined {
  const target = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!target) return undefined;
  const meta = target.querySelector<HTMLMetaElement>(`meta[name="${WEB_BUILD_META_NAME}"]`);
  const content = meta?.content?.trim();
  if (content && BUILD_ID_PATTERN.test(content)) return content;
  const scripts = target.querySelectorAll<HTMLScriptElement>('script[type="module"][src]');
  for (const script of scripts) {
    const assetMatch = MAIN_ASSET_PATTERN.exec(script.getAttribute('src') ?? '');
    if (assetMatch?.[1]) return assetMatch[1];
  }
  return undefined;
}

/** Resolve the current document URL (origin + pathname, preserving sub-paths like `/pier/demo/`). */
export function resolveCurrentDocumentUrl(loc?: Pick<Location, 'origin' | 'pathname'>): string {
  const target = loc ?? (typeof window !== 'undefined' ? window.location : undefined);
  if (!target) return '/';
  const pathname = target.pathname || '/';
  if (target.origin && target.origin !== 'null') {
    try {
      return new URL(pathname, target.origin).href;
    } catch {
      return pathname;
    }
  }
  return pathname;
}

/** True only for real browser dynamic-import / chunk failures; never masks ordinary app errors. */
export function isChunkLoadError(error: unknown): boolean {
  if (error instanceof ChunkStaleError) return true;
  if (error instanceof PierClientError) return false;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown };
  const name = typeof candidate.name === 'string' ? candidate.name : '';
  if (name === 'ChunkLoadError') return true;
  const message =
    error instanceof Error
      ? error.message.trim()
      : typeof candidate.message === 'string'
        ? candidate.message.trim()
        : '';
  if (!message) return false;
  if (EXPLICIT_CHUNK_MESSAGE_PATTERN.test(message)) return true;
  const isTypeError = error instanceof TypeError || name === 'TypeError';
  if (!isTypeError) return false;
  return BROWSER_IMPORT_TYPE_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

interface ReloadTransitionRecord {
  fromBuild: string;
  attemptedTargets: string[];
}

function parseTransition(raw: string | null): ReloadTransitionRecord | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as {
      fromBuild?: unknown;
      toBuild?: unknown;
      attemptedTargets?: unknown;
    };
    if (typeof parsed.fromBuild !== 'string' || !parsed.fromBuild) return undefined;
    if (Array.isArray(parsed.attemptedTargets)) {
      const targets = parsed.attemptedTargets.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      );
      if (targets.length > 0) return { fromBuild: parsed.fromBuild, attemptedTargets: targets };
    }
    if (typeof parsed.toBuild === 'string' && parsed.toBuild) {
      return { fromBuild: parsed.fromBuild, attemptedTargets: [parsed.toBuild] };
    }
  } catch (error) {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[ai-pier] Ignoring malformed chunk reload guard record:', error);
    }
    return undefined;
  }
  return undefined;
}

/**
 * Persistent `fromBuild -> attemptedTargets[]` reload lock (no TTL expiry).
 * Rejects repeat reloads to any target already attempted from `fromBuild` (e.g.
 * `A -> B -> C -> B`), caps total distinct target attempts per `fromBuild` to
 * `MAX_RELOAD_ATTEMPTS_PER_BUILD`, and fails closed when storage is unavailable.
 */
export function tryAcquireAutoReloadLock(
  fromBuild: string,
  toBuild: string,
  options?: ReloadGuardOptions,
): boolean {
  const storage = options?.storage !== undefined ? options.storage : defaultStorage();
  if (!storage) return false;
  try {
    const prev = parseTransition(storage.getItem(CHUNK_RELOAD_GUARD_KEY));
    if (prev && prev.fromBuild === fromBuild) {
      if (prev.attemptedTargets.includes(toBuild)) return false;
      if (prev.attemptedTargets.length >= MAX_RELOAD_ATTEMPTS_PER_BUILD) return false;
      storage.setItem(
        CHUNK_RELOAD_GUARD_KEY,
        JSON.stringify({ fromBuild, attemptedTargets: [...prev.attemptedTargets, toBuild] }),
      );
      return true;
    }
    storage.setItem(
      CHUNK_RELOAD_GUARD_KEY,
      JSON.stringify({ fromBuild, attemptedTargets: [toBuild] }),
    );
    return true;
  } catch (error) {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[ai-pier] Failed to persist chunk reload guard:', error);
    }
    return false;
  }
}

/** Clear the transition lock on boot only after the page actually moved off `fromBuild`. */
export function clearAutoReloadLockOnBoot(
  currentBuildId?: string,
  options?: ReloadGuardOptions,
): void {
  const activeBuildId = currentBuildId ?? readCurrentWebBuildId();
  if (!activeBuildId) return;
  const storage = options?.storage !== undefined ? options.storage : defaultStorage();
  if (!storage) return;
  try {
    const prev = parseTransition(storage.getItem(CHUNK_RELOAD_GUARD_KEY));
    if (!prev) return;
    if (activeBuildId !== prev.fromBuild) {
      if (typeof storage.removeItem === 'function') storage.removeItem(CHUNK_RELOAD_GUARD_KEY);
      else storage.setItem(CHUNK_RELOAD_GUARD_KEY, '');
    }
  } catch (error) {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[ai-pier] Failed to clear chunk reload guard on boot:', error);
    }
  }
}

async function fetchLatestWebBuildId(
  indexUrl: string,
  fetchImpl: typeof fetch,
): Promise<{ reachable: boolean; maintenance?: boolean; buildId?: string }> {
  try {
    const response = await fetchImpl(indexUrl, {
      cache: 'no-store',
      headers: { Accept: 'text/html' },
    });
    const isMaintenance =
      response.status === 503 &&
      (response.headers?.get?.('x-pier-maintenance') === '1' ||
        response.headers?.get?.('x-pier-lifecycle-state') === 'draining');
    if (isMaintenance) return { reachable: false, maintenance: true };
    if (!response.ok) return { reachable: false };
    return { reachable: true, buildId: extractWebBuildIdFromHtml(await response.text()) };
  } catch {
    return { reachable: false };
  }
}

function triggerDefaultReload(): void {
  if (typeof window !== 'undefined') window.location.reload();
}

function waitForReloadOrReject(ms: number, fallbackError: ChunkStaleError): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const timer = setTimeout(() => reject(fallbackError), Math.max(1, ms));
    if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
  });
}

/** Run dynamic `import()` with build-upgrade single reload, draft protection, and reload timeout. */
export async function loadWithChunkRecovery<T>(
  importer: () => Promise<T>,
  options?: ChunkRecoveryOptions,
): Promise<T> {
  try {
    return await importer();
  } catch (error) {
    if (!isChunkLoadError(error)) throw error;
    const currentBuildId = options?.currentBuildId ?? readCurrentWebBuildId();
    const indexUrl = options?.indexUrl ?? resolveCurrentDocumentUrl();
    const fetchImpl = options?.fetchImpl ?? fetch;
    const allowAutoReload = options?.allowAutoReload ?? true;
    const reload = options?.reload ?? triggerDefaultReload;
    const reloadTimeoutMs = options?.reloadTimeoutMs ?? DEFAULT_RELOAD_TIMEOUT_MS;
    const checkUnsavedDrafts = options?.hasUnsavedDrafts ?? (() => hasUnsavedEphemeralDrafts());
    const flushDrafts = options?.flushDrafts ?? flushPendingDrafts;

    const probe = await fetchLatestWebBuildId(indexUrl, fetchImpl);
    const latestBuildId = probe.buildId;
    if (latestBuildId && currentBuildId && latestBuildId !== currentBuildId) {
      if (allowAutoReload) {
        try {
          flushDrafts();
        } catch (flushError) {
          console.debug('[ai-pier] Draft flush skipped before reload:', flushError);
        }
        if (checkUnsavedDrafts()) {
          throw new ChunkStaleError(
            'stale-build',
            `Web build changed from ${currentBuildId} to ${latestBuildId}; auto-reload skipped due to unsaved drafts.`,
            { currentBuildId, latestBuildId, hasUnsavedDrafts: true, cause: error },
          );
        }
        if (tryAcquireAutoReloadLock(currentBuildId, latestBuildId, options)) {
          reload();
          return waitForReloadOrReject(
            reloadTimeoutMs,
            new ChunkStaleError(
              'stale-build',
              `Web build changed from ${currentBuildId} to ${latestBuildId}; automatic reload did not complete.`,
              { currentBuildId, latestBuildId, cause: error },
            ),
          );
        }
      }
      throw new ChunkStaleError(
        'stale-build',
        `Web build changed from ${currentBuildId} to ${latestBuildId}; manual refresh required.`,
        { currentBuildId, latestBuildId, cause: error },
      );
    }
    throw new ChunkStaleError(
      'chunk-load',
      error instanceof Error ? error.message : 'Failed to load view module.',
      { currentBuildId, latestBuildId, cause: error },
    );
  }
}

type LazyComponentConstraint = Parameters<typeof lazy>[0] extends () => Promise<{
  default: infer C;
}>
  ? C
  : never;

/** Wrap a lazy React component loader with chunk-staleness recovery. */
export function lazyWithChunkRecovery<T extends LazyComponentConstraint>(
  importer: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(() => loadWithChunkRecovery(importer));
}

/** Safely prewarm a lazy module without unhandled rejections or forced reloads. */
export function prewarmSafe(loader: () => Promise<unknown>): void {
  void loader().catch((error: unknown) => {
    if (typeof console !== 'undefined' && typeof console.debug === 'function') {
      console.debug('[ai-pier] Deferred module prewarm skipped:', error);
    }
  });
}
