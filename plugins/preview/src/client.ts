import type { PierClient } from '@ai-pier/sdk';
import type {
  CreatePreviewSessionInput,
  DeletePreviewSessionResponse,
  PreviewFrameResponse,
  PreviewInteractInput,
  PreviewSessionSummary,
  PreviewSnapshotResponse,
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

  targets(options: { signal?: AbortSignal } = {}): Promise<PreviewTargetsResponse> {
    return this.requester.requestJson<PreviewTargetsResponse>('/api/plugins/preview/targets', {
      signal: options.signal,
    });
  }

  listSessions(options: { signal?: AbortSignal } = {}): Promise<{
    sessions: PreviewSessionSummary[];
  }> {
    return this.requester.requestJson<{ sessions: PreviewSessionSummary[] }>(
      '/api/plugins/preview/sessions',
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
