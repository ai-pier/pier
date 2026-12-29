import { lazy, type LazyExoticComponent } from 'react';
import { PierClientError } from '@ai-pier/sdk';
import { appBase } from './environment.ts';

export const WEB_BUILD_META_NAME = 'pier-web-build';
export const CHUNK_RELOAD_GUARD_KEY = 'ai-pier.chunk-reload-guard';
export const DEFAULT_RELOAD_COOLDOWN_MS = 30_000;
const MIN_ANY_RELOAD_INTERVAL_MS = 5_000;
const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 350;

const BUILD_ID_PATTERN = /^[A-Za-z0-9._-]{4,64}$/;
const META_TAG_PATTERN = /<meta\b[^>]*>/gi;
const META_NAME_ATTR_PATTERN = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const META_CONTENT_ATTR_PATTERN = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const ENTRY_SCRIPT_PATTERN = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
const MAIN_ASSET_PATTERN = /assets\/(main-[A-Za-z0-9._-]+\.js)(?:[?#]|$)/i;

const CHUNK_ERROR_MESSAGE_PATTERN =
  /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|loading (?:css )?chunk [^\s]+ failed|unable to preload css|dynamically imported module/i;

export type ChunkRecoveryErrorKind = 'stale-build' | 'chunk-load';

export class ChunkStaleError extends Error {
  readonly kind: ChunkRecoveryErrorKind;
  readonly currentBuildId?: string;
  readonly latestBuildId?: string;
  readonly cause?: unknown;

  constructor(
    kind: ChunkRecoveryErrorKind,
    message: string,
    options?: { currentBuildId?: string; latestBuildId?: string; cause?: unknown },
  ) {
    super(message);
    this.name = 'ChunkStaleError';
    this.kind = kind;
    this.currentBuildId = options?.currentBuildId;
    this.latestBuildId = options?.latestBuildId;
    this.cause = options?.cause;
  }
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ReloadGuardOptions {
  storage?: StorageLike | null;
  now?: () => number;
  cooldownMs?: number;
}

export interface ChunkRecoveryOptions extends ReloadGuardOptions {
  /** Whether a confirmed server build change may trigger a single guarded page reload. */
  allowAutoReload?: boolean;
  /** Override index HTML URL (defaults to `appBase()`). */
  indexUrl?: string;
  /** Override current page build ID (defaults to reading `<meta name="pier-web-build">`). */
  currentBuildId?: string;
  /** Override `fetch` for unit tests. */
  fetchImpl?: typeof fetch;
  /** Override `window.location.reload` for unit tests. */
  reload?: () => void;
  /** Delay before retrying a transient chunk failure (ms). */
  retryDelayMs?: number;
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
    const src = script.getAttribute('src') ?? '';
    const assetMatch = MAIN_ASSET_PATTERN.exec(src);
    if (assetMatch?.[1]) return assetMatch[1];
  }
  return undefined;
}

/** True only for dynamic module/chunk load failures; never masks ordinary app errors. */
export function isChunkLoadError(error: unknown): boolean {
  if (error instanceof ChunkStaleError) return true;
  if (error instanceof PierClientError) return false;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown };
  const name = typeof candidate.name === 'string' ? candidate.name : '';
  if (name === 'ChunkLoadError') return true;
  const message =
    error instanceof Error
      ? error.message
      : typeof candidate.message === 'string'
        ? candidate.message
        : '';
  return message.length > 0 && CHUNK_ERROR_MESSAGE_PATTERN.test(message);
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

interface ReloadGuardRecord {
  buildId: string;
  at: number;
}

function parseReloadGuardRecord(raw: string | null): ReloadGuardRecord | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { buildId?: unknown; at?: unknown };
    if (typeof parsed.buildId === 'string' && typeof parsed.at === 'number') {
      return { buildId: parsed.buildId, at: parsed.at };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Guarded reload lock in `sessionStorage`; fails closed when storage is unavailable. */
export function tryAcquireAutoReloadLock(
  latestBuildId: string,
  options?: ReloadGuardOptions,
): boolean {
  const storage = options?.storage !== undefined ? options.storage : defaultStorage();
  if (!storage) return false;
  const now = (options?.now ?? Date.now)();
  const cooldownMs = options?.cooldownMs ?? DEFAULT_RELOAD_COOLDOWN_MS;
  try {
    const prev = parseReloadGuardRecord(storage.getItem(CHUNK_RELOAD_GUARD_KEY));
    if (prev) {
      const elapsed = now - prev.at;
      if (elapsed >= 0 && elapsed < MIN_ANY_RELOAD_INTERVAL_MS) return false;
      if (prev.buildId === latestBuildId && elapsed >= 0 && elapsed < cooldownMs) return false;
    }
    storage.setItem(CHUNK_RELOAD_GUARD_KEY, JSON.stringify({ buildId: latestBuildId, at: now }));
    return true;
  } catch {
    return false;
  }
}

async function fetchLatestWebBuildId(
  indexUrl: string,
  fetchImpl: typeof fetch,
): Promise<{ reachable: boolean; buildId?: string }> {
  try {
    const response = await fetchImpl(indexUrl, {
      cache: 'no-store',
      headers: { Accept: 'text/html' },
    });
    if (!response.ok) return { reachable: false };
    const html = await response.text();
    return { reachable: true, buildId: extractWebBuildIdFromHtml(html) };
  } catch {
    return { reachable: false };
  }
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function triggerDefaultReload(): void {
  if (typeof window !== 'undefined') {
    window.location.reload();
  }
}

/** Run dynamic `import()` with build-upgrade single reload and transient retry. */
export async function loadWithChunkRecovery<T>(
  importer: () => Promise<T>,
  options?: ChunkRecoveryOptions,
): Promise<T> {
  try {
    return await importer();
  } catch (error) {
    if (!isChunkLoadError(error)) throw error;

    const currentBuildId = options?.currentBuildId ?? readCurrentWebBuildId();
    const indexUrl = options?.indexUrl ?? appBase();
    const fetchImpl = options?.fetchImpl ?? fetch;
    const allowAutoReload = options?.allowAutoReload ?? true;
    const reload = options?.reload ?? triggerDefaultReload;
    const retryDelayMs = options?.retryDelayMs ?? DEFAULT_TRANSIENT_RETRY_DELAY_MS;

    const checkUpgradeAndMaybeReload = (
      latestBuildId: string | undefined,
    ): Promise<never> | null => {
      if (!latestBuildId || !currentBuildId || latestBuildId === currentBuildId) return null;
      if (allowAutoReload && tryAcquireAutoReloadLock(latestBuildId, options)) {
        reload();
        // Keep the Suspense boundary pending while the browser navigates to the
        // reloaded document so the user never sees a brief error flash.
        return new Promise<never>(() => {});
      }
      throw new ChunkStaleError(
        'stale-build',
        `Web build changed from ${currentBuildId} to ${latestBuildId}; manual refresh required.`,
        { currentBuildId, latestBuildId, cause: error },
      );
    };

    let probe = await fetchLatestWebBuildId(indexUrl, fetchImpl);
    const upgradeHold = checkUpgradeAndMaybeReload(probe.buildId);
    if (upgradeHold) return upgradeHold;

    await sleep(retryDelayMs);
    if (!probe.reachable) {
      probe = await fetchLatestWebBuildId(indexUrl, fetchImpl);
      const retryUpgradeHold = checkUpgradeAndMaybeReload(probe.buildId);
      if (retryUpgradeHold) return retryUpgradeHold;
    }

    if (probe.reachable) {
      try {
        return await importer();
      } catch (retryError) {
        if (!isChunkLoadError(retryError)) throw retryError;
        throw new ChunkStaleError(
          'chunk-load',
          retryError instanceof Error ? retryError.message : 'Failed to load view module.',
          { currentBuildId, latestBuildId: probe.buildId, cause: retryError },
        );
      }
    }

    throw new ChunkStaleError(
      'chunk-load',
      error instanceof Error ? error.message : 'Failed to load view module.',
      { currentBuildId, latestBuildId: probe.buildId, cause: error },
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

/**
 * Safely prewarm a lazy module during idle time or hover without surfacing
 * unhandled promise rejections or forcing reloads when assets rotate.
 */
export function prewarmSafe(loader: () => Promise<unknown>): void {
  void loader().catch((error: unknown) => {
    if (typeof console !== 'undefined' && typeof console.debug === 'function') {
      console.debug('[ai-pier] Deferred module prewarm skipped:', error);
    }
  });
}
