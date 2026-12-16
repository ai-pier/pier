import type { PierClient } from '@ai-pier/sdk';
import type {
  CreatePreviewSessionInput,
  DeletePreviewSessionResponse,
  PreviewDevicesResponse,
  PreviewFrameResponse,
  PreviewInteractInput,
  PreviewPickedElement,
  PreviewProxyHttpInput,
  PreviewProxyHttpResponse,
  PreviewSessionSummary,
  PreviewSnapshotResponse,
  PreviewStreamTicketResponse,
  PreviewTargetsResponse,
} from './model.ts';

export interface PreviewJsonRequester {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}

export class PreviewClient {
  private readonly requester: PreviewJsonRequester;

  constructor(client: PierClient | PreviewJsonRequester) {
    this.requester = client;
  }

  devices(options: { signal?: AbortSignal } = {}): Promise<PreviewDevicesResponse> {
    return this.requester.requestJson<PreviewDevicesResponse>('/api/plugins/preview/devices', {
      signal: options.signal,
    });
  }

  targets(
    options: { deviceId?: string; signal?: AbortSignal } = {},
  ): Promise<PreviewTargetsResponse> {
    const query = options.deviceId ? '?deviceId=' + encodeURIComponent(options.deviceId) : '';
    return this.requester.requestJson<PreviewTargetsResponse>(
      '/api/plugins/preview/targets' + query,
      {
        signal: options.signal,
      },
    );
  }

  proxy(
    input: PreviewProxyHttpInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<PreviewProxyHttpResponse> {
    return this.requester.requestJson<PreviewProxyHttpResponse>('/api/plugins/preview/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: options.signal,
    });
  }

  listSessions(options: { deviceId?: string; signal?: AbortSignal } = {}): Promise<{
    sessions: PreviewSessionSummary[];
  }> {
    const query = options.deviceId ? '?deviceId=' + encodeURIComponent(options.deviceId) : '';
    return this.requester.requestJson<{ sessions: PreviewSessionSummary[] }>(
      '/api/plugins/preview/sessions' + query,
      { signal: options.signal },
    );
  }

  createSession(
    input: CreatePreviewSessionInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<PreviewSessionSummary> {
    return this.requester.requestJson<PreviewSessionSummary>('/api/plugins/preview/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: options.signal,
    });
  }

  getSession(
    sessionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<PreviewSessionSummary> {
    return this.requester.requestJson<PreviewSessionSummary>(
      '/api/plugins/preview/sessions/' + encodeURIComponent(sessionId),
      { signal: options.signal },
    );
  }

  frame(
    sessionId: string,
    options: { imageType?: 'jpeg' | 'png'; signal?: AbortSignal } = {},
  ): Promise<PreviewFrameResponse> {
    const query = options.imageType ? '?imageType=' + encodeURIComponent(options.imageType) : '';
    return this.requester.requestJson<PreviewFrameResponse>(
      '/api/plugins/preview/sessions/' + encodeURIComponent(sessionId) + '/frame' + query,
      { signal: options.signal },
    );
  }

  issueStreamTicket(
    sessionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<PreviewStreamTicketResponse> {
    return this.requester.requestJson<PreviewStreamTicketResponse>(
      '/api/plugins/preview/sessions/' + encodeURIComponent(sessionId) + '/stream-ticket',
      { method: 'POST', signal: options.signal },
    );
  }

  interact(
    sessionId: string,
    input: PreviewInteractInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<PreviewFrameResponse> {
    return this.requester.requestJson<PreviewFrameResponse>(
      '/api/plugins/preview/sessions/' + encodeURIComponent(sessionId) + '/interact',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: options.signal,
      },
    );
  }

  inspect(
    sessionId: string,
    coords: { x: number; y: number },
    options: { signal?: AbortSignal } = {},
  ): Promise<PreviewPickedElement> {
    return this.requester.requestJson<PreviewPickedElement>(
      '/api/plugins/preview/sessions/' + encodeURIComponent(sessionId) + '/inspect',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(coords),
        signal: options.signal,
      },
    );
  }

  snapshot(
    sessionId: string,
    options: { fullPage?: boolean; signal?: AbortSignal } = {},
  ): Promise<PreviewSnapshotResponse> {
    return this.requester.requestJson<PreviewSnapshotResponse>(
      '/api/plugins/preview/sessions/' + encodeURIComponent(sessionId) + '/snapshot',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options.fullPage ? { fullPage: true } : {}),
        signal: options.signal,
      },
    );
  }

  closeSession(
    sessionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<DeletePreviewSessionResponse> {
    return this.requester.requestJson<DeletePreviewSessionResponse>(
      '/api/plugins/preview/sessions/' + encodeURIComponent(sessionId),
      { method: 'DELETE', signal: options.signal },
    );
  }
}
