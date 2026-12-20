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
    init: RequestInit,
    acceptNotModified = false,
    omitAuth = false,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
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
  protected async request<T>(path: string, init: RequestInit, omitAuth = false): Promise<T> {
    return (await this.response(path, init, false, omitAuth)).json() as Promise<T>;
  }
}
