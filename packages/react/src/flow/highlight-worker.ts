import type { HLJSApi } from 'highlight.js';

interface HighlightCacheEntry {
  html: string | null;
  bytes: number;
}

interface HighlightWorkerResponse {
  id: number;
  html: string | null;
  error?: string;
}

interface PendingJob {
  cacheKey: string;
  resolve: (html: string | null) => void;
}

const MAX_CACHE_ENTRIES = 200;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_SINGLE_ENTRY_BYTES = 256 * 1024;

const cache = new Map<string, HighlightCacheEntry>();
let cacheBytes = 0;

let nextJobId = 1;
let configuredWorkerUrl: string | null = null;
let workerInstance: Worker | null = null;
let workerUnavailable = false;
let fallbackEnginePromise: Promise<HLJSApi> | null = null;
const pendingJobs = new Map<number, PendingJob>();

/**
 * Registers the URL of the built highlight.worker.js module so browser hosts
 * run syntax highlighting off the main thread without issuing speculative 404 requests.
 */
export function setHighlightWorkerUrl(url: string | null): void {
  if (configuredWorkerUrl === url) return;
  configuredWorkerUrl = url;
  workerUnavailable = false;
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
  }
}

/** Fast deterministic FNV-1a 64-bit-like dual-32 hash for cache key prefixing. */
function hashCodeString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${input.length}`;
}

export function buildHighlightCacheKey(language: string, code: string): string {
  return `${language.toLowerCase()}\0${hashCodeString(code)}\0${code}`;
}

export function getCachedHighlight(language: string, code: string): string | null | undefined {
  const key = buildHighlightCacheKey(language, code);
  const entry = cache.get(key);
  if (!entry) return undefined;
  // Refresh LRU order.
  cache.delete(key);
  cache.set(key, entry);
  return entry.html;
}

function setCachedHighlight(key: string, html: string | null): void {
  const bytes = (html ? html.length * 2 : 0) + key.length * 2;
  if (bytes > MAX_SINGLE_ENTRY_BYTES) return;
  const existing = cache.get(key);
  if (existing) {
    cacheBytes -= existing.bytes;
    cache.delete(key);
  }
  while (
    cache.size >= MAX_CACHE_ENTRIES ||
    (cacheBytes + bytes > MAX_CACHE_BYTES && cache.size > 0)
  ) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest) cacheBytes -= oldest.bytes;
  }
  cache.set(key, { html, bytes });
  cacheBytes += bytes;
}

async function highlightWithFallback(code: string, language: string): Promise<string | null> {
  if (!fallbackEnginePromise) {
    fallbackEnginePromise = import('highlight.js/lib/common').then((mod) => mod.default);
  }
  const engine = await fallbackEnginePromise;
  if (!engine.getLanguage(language)) return null;
  return engine.highlight(code, { language, ignoreIllegals: true }).value;
}

function rejectWorkerAndFallback(reason: string): void {
  workerUnavailable = true;
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
  }
  if (pendingJobs.size > 0 && typeof console !== 'undefined') {
    console.warn(`[highlight-worker] falling back to main-thread async highlight: ${reason}`);
  }
  const orphaned = [...pendingJobs.values()];
  pendingJobs.clear();
  for (const job of orphaned) {
    job.resolve(null);
  }
}

function getWorker(): Worker | null {
  if (workerUnavailable || !configuredWorkerUrl || typeof Worker === 'undefined') return null;
  if (workerInstance) return workerInstance;
  try {
    const worker = new Worker(configuredWorkerUrl, {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<HighlightWorkerResponse>) => {
      const { id, html } = event.data;
      const job = pendingJobs.get(id);
      if (!job) return;
      pendingJobs.delete(id);
      setCachedHighlight(job.cacheKey, html);
      job.resolve(html);
    };
    worker.onerror = (event: ErrorEvent) => {
      rejectWorkerAndFallback(event.message || 'worker error');
    };
    workerInstance = worker;
    return worker;
  } catch (err: unknown) {
    workerUnavailable = true;
    if (typeof console !== 'undefined') {
      console.warn(
        `[highlight-worker] Worker initialization unavailable, using async fallback: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }
}

/**
 * Highlights `code` asynchronously off the main thread when Web Workers are available,
 * backed by a bounded LRU cache. Falls back gracefully in SSR/Node or restricted bundles.
 */
export function highlightCodeAsync(code: string, language: string): Promise<string | null> {
  const normalizedLang = language.trim().toLowerCase();
  if (!normalizedLang || !code) return Promise.resolve(null);

  const cacheKey = buildHighlightCacheKey(normalizedLang, code);
  const cached = cache.get(cacheKey);
  if (cached !== undefined) {
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return Promise.resolve(cached.html);
  }

  const worker = getWorker();
  if (worker) {
    const id = nextJobId++;
    return new Promise<string | null>((resolve) => {
      pendingJobs.set(id, { cacheKey, resolve });
      worker.postMessage({ id, code, language: normalizedLang });
    });
  }

  return highlightWithFallback(code, normalizedLang).then((html) => {
    setCachedHighlight(cacheKey, html);
    return html;
  });
}

export function getHighlightCacheStats(): { entries: number; bytes: number } {
  return { entries: cache.size, bytes: cacheBytes };
}

export function clearHighlightCache(): void {
  cache.clear();
  cacheBytes = 0;
}
