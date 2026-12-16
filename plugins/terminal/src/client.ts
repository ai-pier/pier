import type {
  CreateTerminalInput,
  CreateTerminalResponse,
  TerminalDeviceInfo,
  TerminalSessionInfo,
  TerminalShellsResponse,
  TerminalStreamTokenResponse,
  TerminalWsTicketResponse,
} from './model.ts';

export interface TerminalJsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

export class TerminalClient {
  private readonly api: TerminalJsonClient;

  constructor(api: TerminalJsonClient) {
    this.api = api;
  }

  async listDevices(options: { signal?: AbortSignal } = {}): Promise<TerminalDeviceInfo[]> {
    const res = await this.api.requestJson<{ devices: TerminalDeviceInfo[] }>(
      '/api/plugins/terminal/devices',
      { signal: options.signal },
    );
    return res.devices;
  }

  listShells(
    options: { deviceId?: string; signal?: AbortSignal } = {},
  ): Promise<TerminalShellsResponse> {
    const params = new URLSearchParams();
    if (options.deviceId) params.set('deviceId', options.deviceId);
    return this.api.requestJson<TerminalShellsResponse>(
      '/api/plugins/terminal/shells' + (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
  }

  async listSessions(
    options: {
      deviceId?: string;
      sessionId?: string;
      includeExited?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<TerminalSessionInfo[]> {
    const params = new URLSearchParams();
    if (options.deviceId) params.set('deviceId', options.deviceId);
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

  issueWsTicket(
    termId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<TerminalWsTicketResponse> {
    return this.api.requestJson<TerminalWsTicketResponse>(
      '/api/plugins/terminal/sessions/' + encodeURIComponent(termId) + '/ws-ticket',
      { signal: options.signal, method: 'POST' },
    );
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
