import type { PierClient } from '@ai-pier/sdk';
import type {
  StandbyCandidatesResponse,
  StandbyDismissReturnInput,
  StandbyDuty,
  StandbyPolicy,
  StandbyPolicyPutInput,
  StandbyReturnInput,
  StandbyReturnRecipeInput,
  StandbyReturnRecipeResponse,
  StandbyReturnResponse,
  StandbyStatusResponse,
  StandbySwitchInput,
  StandbySwitchResponse,
} from './model.ts';

export function buildStandbyStatusPath(filter?: {
  sessionId?: string;
  matterId?: string;
  limit?: number;
}): string {
  const params = new URLSearchParams();
  if (filter?.sessionId) params.set('sessionId', filter.sessionId);
  if (filter?.matterId) params.set('matterId', filter.matterId);
  if (filter?.limit !== undefined) params.set('limit', String(filter.limit));
  const query = params.toString();
  return query ? `/api/plugins/standby/status?${query}` : '/api/plugins/standby/status';
}

export class StandbyClient {
  private readonly client: PierClient;

  constructor(client: PierClient) {
    this.client = client;
  }

  getPolicy(): Promise<{ policy: StandbyPolicy }> {
    return this.client.requestJson<{ policy: StandbyPolicy }>('/api/plugins/standby/policy');
  }

  updatePolicy(input: StandbyPolicyPutInput): Promise<{ policy: StandbyPolicy }> {
    return this.client.requestJson<{ policy: StandbyPolicy }>('/api/plugins/standby/policy', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  getStatus(filter?: {
    sessionId?: string;
    matterId?: string;
    limit?: number;
  }): Promise<StandbyStatusResponse> {
    return this.client.requestJson<StandbyStatusResponse>(buildStandbyStatusPath(filter));
  }

  listCandidates(): Promise<StandbyCandidatesResponse> {
    return this.client.requestJson<StandbyCandidatesResponse>('/api/plugins/standby/candidates');
  }

  switchChannel(input: StandbySwitchInput): Promise<StandbySwitchResponse> {
    return this.client.requestJson<StandbySwitchResponse>('/api/plugins/standby/switch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  returnToOrigin(input: StandbyReturnInput): Promise<StandbyReturnResponse> {
    return this.client.requestJson<StandbyReturnResponse>('/api/plugins/standby/return', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  returnRecipe(input: StandbyReturnRecipeInput = {}): Promise<StandbyReturnRecipeResponse> {
    return this.client.requestJson<StandbyReturnRecipeResponse>(
      '/api/plugins/standby/return-recipe',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }

  dismissReturn(
    input: StandbyDismissReturnInput,
  ): Promise<{ duty?: StandbyDuty; dismissedWorker?: boolean }> {
    return this.client.requestJson<{ duty?: StandbyDuty; dismissedWorker?: boolean }>(
      '/api/plugins/standby/dismiss-return',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
}
