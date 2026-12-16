import type { PierClient } from '@ai-pier/sdk';
import type {
  ScreenStatusResponse,
  ScreenTargetsResponse,
  ScreenTicketRequestBody,
  ScreenTicketResponse,
} from './model.ts';

export class ScreenClient {
  private readonly pier: PierClient;

  constructor(pier: PierClient) {
    this.pier = pier;
  }

  targets(
    options: {
      sessionId?: string;
      deviceId?: string;
      refresh?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<ScreenTargetsResponse> {
    const qs = new URLSearchParams();
    if (options.sessionId) qs.set('sessionId', options.sessionId);
    if (options.deviceId) qs.set('deviceId', options.deviceId);
    if (options.refresh) qs.set('refresh', 'true');
    const suffix = qs.size > 0 ? `?${qs.toString()}` : '';
    return this.pier.requestJson(`/api/plugins/screen/targets${suffix}`, {
      signal: options.signal,
    });
  }

  status(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<ScreenStatusResponse> {
    const suffix = options.refresh ? '?refresh=true' : '';
    return this.pier.requestJson(`/api/plugins/screen/status${suffix}`, {
      signal: options.signal,
    });
  }

  issueTicket(
    input: ScreenTicketRequestBody,
    options: { signal?: AbortSignal } = {},
  ): Promise<ScreenTicketResponse> {
    return this.pier.requestJson('/api/plugins/screen/ticket', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: options.signal,
    });
  }
}
