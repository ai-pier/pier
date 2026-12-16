import type {
  CreateTerminalInput,
  CreateTerminalResponse,
  TerminalSessionInfo,
  TerminalStreamTokenResponse,
} from './model.ts';

export interface TerminalJsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

export class TerminalClient {
  private readonly api: TerminalJsonClient;

  constructor(api: TerminalJsonClient) {
    this.api = api;
  }

  async listSessions(
    options: { sessionId?: string; includeExited?: boolean; signal?: AbortSignal } = {},
  ): Promise<TerminalSessionInfo[]> {
    const params = new URLSearchParams();
    if (options.sessionId) params.set('sessionId', options.sessionId);
    if (options.includeExited === false) params.set('includeExited', '0');
    const res = await this.api.requestJson<{ terminals: TerminalSessionInfo[] }>(
      '/api/plugins/terminal/sessions' + (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
    return res.terminals;
  }

  createSession(
    input: CreateTerminalInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<CreateTerminalResponse> {
    return this.api.requestJson<CreateTerminalResponse>('/api/plugins/terminal/sessions', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  async getSession(
    termId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<TerminalSessionInfo> {
    const res = await this.api.requestJson<{ terminal: TerminalSessionInfo }>(
      '/api/plugins/terminal/sessions/' + encodeURIComponent(termId),
      { signal: options.signal },
    );
    return res.terminal;
  }

  issueStreamToken(
    termId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<TerminalStreamTokenResponse> {
    return this.api.requestJson<TerminalStreamTokenResponse>(
      '/api/plugins/terminal/sessions/' + encodeURIComponent(termId) + '/stream-token',
      { signal: options.signal, method: 'POST' },
    );
  }

  sendInput(
    termId: string,
    data: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ ok: true; bytes: number }> {
    return this.api.requestJson<{ ok: true; bytes: number }>(
      '/api/plugins/terminal/sessions/' + encodeURIComponent(termId) + '/input',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data }),
      },
    );
  }

  resize(
    termId: string,
    cols: number,
    rows: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ ok: true; cols: number; rows: number }> {
    return this.api.requestJson<{ ok: true; cols: number; rows: number }>(
      '/api/plugins/terminal/sessions/' + encodeURIComponent(termId) + '/resize',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cols, rows }),
      },
    );
  }

  closeSession(
    termId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ closed: boolean; termId: string }> {
    return this.api.requestJson<{ closed: boolean; termId: string }>(
      '/api/plugins/terminal/sessions/' + encodeURIComponent(termId),
      { signal: options.signal, method: 'DELETE' },
    );
  }
}
