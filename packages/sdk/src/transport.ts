export class PierClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string;
  readonly details?: unknown;
  constructor(
    code: string,
    message: string,
    status: number,
    requestId?: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'PierClientError';
    this.code = code;
    this.status = status;
    this.requestId = requestId;
    if (details !== undefined) this.details = details;
  }
}

function extractTransportCauseCode(error: unknown, depth = 0): string | undefined {
  if (depth > 4 || !error || typeof error !== 'object') return undefined;
  const rec = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (Array.isArray(rec.errors)) {
    if (rec.errors.length === 0) return undefined;
    const itemCodes = rec.errors.map((item) => extractTransportCauseCode(item, depth + 1));
    const codes = itemCodes.filter((code): code is string => Boolean(code));
    if (codes.length === rec.errors.length && codes.every((code) => code === 'ECONNREFUSED')) {
      return 'ECONNREFUSED';
    }
    const nonRefused = codes.find((code) => code !== 'ECONNREFUSED');
    if (nonRefused) return nonRefused;
    return typeof rec.code === 'string' && rec.code && rec.code !== 'ECONNREFUSED'
      ? rec.code
      : undefined;
  }
  if (typeof rec.code === 'string' && rec.code) return rec.code;
  return rec.cause !== undefined ? extractTransportCauseCode(rec.cause, depth + 1) : undefined;
}

function isLoopbackBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return (
      host === 'localhost' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      /^127(?:\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return true;
  }
}

/**
 * Normalize raw fetch/socket failures on idempotent write endpoints so callers
 * never lose `requestId` or confuse post-connect timeouts with a clean refusal.
 */
export function wrapWriteTransportError(
  error: unknown,
  requestId: string | undefined,
  unknownMessage: string,
  signal?: AbortSignal,
  baseUrl?: string,
): never {
  if (error instanceof PierClientError || signal?.aborted) throw error;
  const causeCode = extractTransportCauseCode(error);
  if (causeCode === 'ECONNREFUSED') {
    const targetLabel = isLoopbackBaseUrl(baseUrl) ? '本机 Pier 服务' : '目标 Pier 服务';
    throw new PierClientError(
      'local_daemon_unavailable',
      `无法连接${targetLabel}，请确认服务正在运行。`,
      503,
      requestId,
      { causeCode },
    );
  }
  throw new PierClientError(
    'delivery_unknown',
    unknownMessage,
    502,
    requestId,
    causeCode ? { causeCode } : undefined,
  );
}

const MAX_ETAG_CACHE_ENTRIES = 32;

function normalizeEtagValue(etag: string | null): string | undefined {
  if (!etag) return undefined;
  const trimmed = etag.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
}

function etagCacheKey(path: string, headers: Headers, credentials?: RequestCredentials): string {
  const extras: string[] = [];
  const cred = credentials ?? '';
  if (cred) extras.push(`credentials=${cred}`);
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'if-none-match' || lower === 'cache-control') return;
    extras.push(`${lower}=${value}`);
  });
  if (extras.length === 0) return path;
  extras.sort();
  return `${path}\0${extras.join('\0')}`;
}

export type TokenRefreshCallback = () =>
  | Promise<string | null | undefined | void>
  | string
  | null
  | undefined
  | void;

export interface PierTransportOptions {
  baseUrl?: string;
  token?: string;
  fetch?: typeof fetch;
  /**
   * Optional async hook invoked on HTTP 401 responses to obtain a fresh Bearer token
   * and retry the request once transparently. Concurrent 401s share a single refresh.
   */
  onTokenExpired?: TokenRefreshCallback;
}

function isNonReplayableBody(body: BodyInit | null | undefined): boolean {
  return typeof ReadableStream !== 'undefined' && body instanceof ReadableStream;
}

async function discardResponseBody(res: Response): Promise<void> {
  if (!res.body) return;
  try {
    await res.body.cancel();
  } catch (error) {
    void error;
  }
}

export class PierTransport {
  protected readonly base: string;
  protected token: string;
  protected readonly transport: typeof fetch;
  protected readonly onTokenExpired?: TokenRefreshCallback;
  private refreshInFlight?: Promise<string | undefined>;
  private readonly etagCache = new Map<string, { etag: string; data: unknown }>();
  constructor(options: PierTransportOptions = {}) {
    this.base = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.token = options.token ?? '';
    this.transport = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.onTokenExpired = options.onTokenExpired;
  }

  get baseUrl(): string {
    return this.base;
  }

  setToken(nextToken: string): void {
    this.token = nextToken;
  }

  protected async refreshAccessToken(failedToken?: string): Promise<string | undefined> {
    if (!this.onTokenExpired) return undefined;
    if (failedToken && this.token && this.token !== failedToken) {
      return this.token;
    }
    if (!this.refreshInFlight) {
      const invoke = this.onTokenExpired;
      const tokenAtStart = this.token;
      this.refreshInFlight = Promise.resolve()
        .then(() => invoke())
        .then((next) => {
          const trimmed = typeof next === 'string' && next.trim() ? next.trim() : undefined;
          if (trimmed) {
            if (this.token === tokenAtStart || !this.token) {
              this.token = trimmed;
            }
            return this.token || trimmed;
          }
          return this.token && this.token !== tokenAtStart ? this.token : undefined;
        })
        .finally(() => {
          this.refreshInFlight = undefined;
        });
    }
    return this.refreshInFlight;
  }

  private async sendWithToken(
    path: string,
    init: RequestInit,
    omitAuth: boolean,
    token: string,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (token && !omitAuth) headers.set('Authorization', 'Bearer ' + token);
    return this.transport(this.base + path, {
      ...init,
      headers,
      redirect: 'error',
      cache: 'no-store',
    });
  }

  protected async response(
    path: string,
    init: RequestInit = {},
    acceptNotModified = false,
    omitAuth = false,
  ): Promise<Response> {
    const attemptedToken = this.token;
    let res = await this.sendWithToken(path, init, omitAuth, attemptedToken);
    if (
      res.status === 401 &&
      !omitAuth &&
      this.onTokenExpired &&
      !init.signal?.aborted &&
      !isNonReplayableBody(init.body)
    ) {
      if (this.token && this.token !== attemptedToken) {
        const externalToken = this.token;
        await discardResponseBody(res);
        res = await this.sendWithToken(path, init, omitAuth, externalToken);
        if (res.status === 401 && !init.signal?.aborted) {
          const refreshed = await this.refreshAccessToken(externalToken);
          const fallbackToken =
            refreshed && refreshed !== externalToken
              ? refreshed
              : this.token && this.token !== externalToken
                ? this.token
                : undefined;
          if (fallbackToken && !init.signal?.aborted) {
            await discardResponseBody(res);
            res = await this.sendWithToken(path, init, omitAuth, fallbackToken);
          }
        }
      } else {
        const refreshed = await this.refreshAccessToken(attemptedToken);
        const retryToken =
          refreshed && refreshed !== attemptedToken
            ? refreshed
            : this.token && this.token !== attemptedToken
              ? this.token
              : undefined;
        if (retryToken && !init.signal?.aborted) {
          await discardResponseBody(res);
          res = await this.sendWithToken(path, init, omitAuth, retryToken);
        }
      }
    }
    if (!res.ok && !(acceptNotModified && res.status === 304)) {
      const data = await res.json().catch(() => ({}));
      throw new PierClientError(
        data.error?.code ?? 'http_error',
        data.error?.message ?? res.statusText,
        res.status,
        data.requestId,
        data.error?.details,
      );
    }
    return res;
  }
  async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!path.startsWith('/api/')) throw new Error('Expected an API path');
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    const cacheControl = headers.get('cache-control')?.toLowerCase() ?? '';
    const useEtagCache =
      method === 'GET' &&
      !headers.has('if-none-match') &&
      !cacheControl.includes('no-cache') &&
      !cacheControl.includes('no-store');
    if (!useEtagCache) {
      return this.request<T>(path, init);
    }

    const key = etagCacheKey(path, headers, init.credentials);
    const previous = this.etagCache.get(key);
    if (previous) {
      headers.set('If-None-Match', previous.etag);
    }
    const res = await this.response(path, { ...init, headers }, Boolean(previous), false);
    const etag = res.headers.get('etag')?.trim() || undefined;
    if (res.status === 304) {
      if (!previous || (etag && normalizeEtagValue(etag) !== normalizeEtagValue(previous.etag))) {
        this.etagCache.delete(key);
        return this.request<T>(path, init);
      }
      // Refresh LRU ordering.
      this.etagCache.delete(key);
      this.etagCache.set(key, { etag: etag ?? previous.etag, data: previous.data });
      return structuredClone(previous.data) as T;
    }

    const data = (await res.json()) as T;
    if (res.status === 200 && etag) {
      this.etagCache.delete(key);
      this.etagCache.set(key, { etag, data: structuredClone(data) });
      if (this.etagCache.size > MAX_ETAG_CACHE_ENTRIES) {
        const oldestKey = this.etagCache.keys().next().value;
        if (oldestKey !== undefined) this.etagCache.delete(oldestKey);
      }
    } else {
      this.etagCache.delete(key);
    }
    return data;
  }
  protected async request<T>(path: string, init: RequestInit = {}, omitAuth = false): Promise<T> {
    return (await this.response(path, init, false, omitAuth)).json() as Promise<T>;
  }
}
