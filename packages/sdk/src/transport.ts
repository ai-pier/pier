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

export class PierTransport {
  protected readonly base: string;
  protected readonly token: string;
  protected readonly transport: typeof fetch;
  constructor(options: { baseUrl?: string; token?: string; fetch?: typeof fetch } = {}) {
    this.base = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.token = options.token ?? '';
    this.transport = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  get baseUrl(): string {
    return this.base;
  }

  protected async response(
    path: string,
    init: RequestInit = {},
    acceptNotModified = false,
    omitAuth = false,
  ): Promise<Response> {
    const headers = new Headers(init?.headers);
    if (this.token && !omitAuth) headers.set('Authorization', 'Bearer ' + this.token);
    const res = await this.transport(this.base + path, {
      ...init,
      headers,
      redirect: 'error',
      cache: 'no-store',
    });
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
  requestJson<T>(path: string, init: RequestInit = {}) {
    if (!path.startsWith('/api/')) throw new Error('Expected an API path');
    return this.request<T>(path, init);
  }
  protected async request<T>(path: string, init: RequestInit = {}, omitAuth = false): Promise<T> {
    return (await this.response(path, init, false, omitAuth)).json() as Promise<T>;
  }
}
