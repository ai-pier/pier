import type {
  AppliedProfileRecord,
  EvalPresetId,
  EvalRunRecord,
  EvalUnitRecord,
  StartEvalRunInput,
} from './model.ts';
import type { DiscoveredProvider } from './provider-discovery.ts';
import type { EvalRunReport } from './report.ts';

export type EvalRequester =
  | { requestJson<T>(path: string, init?: RequestInit): Promise<T> }
  | { request<T>(path: string, init?: RequestInit): Promise<T> };

async function sendRequest<T>(
  requester: EvalRequester,
  path: string,
  init?: RequestInit,
): Promise<T> {
  if ('requestJson' in requester && typeof requester.requestJson === 'function') {
    return requester.requestJson<T>(path, init);
  }
  if ('request' in requester && typeof requester.request === 'function') {
    return requester.request<T>(path, init);
  }
  throw new Error('EvalClient requires a requester with request() or requestJson()');
}

export interface EvalPresetsResponse {
  presets: Array<{
    id: EvalPresetId;
    label: string;
    description: string;
    coordinatorScenarios: string[];
    workerTracks: string[];
    estimatedMinutes: number;
  }>;
  coordinatorScenarios: Array<{
    code: string;
    id: string;
    track: string;
    title: string;
    summary: string;
  }>;
  workerTracks: Array<{ code: string; role: string; title: string; summary: string }>;
}

export class EvalClient {
  private readonly requester: EvalRequester;

  constructor(requester: EvalRequester) {
    this.requester = requester;
  }

  getPresets(): Promise<EvalPresetsResponse> {
    return sendRequest<EvalPresetsResponse>(this.requester, '/api/plugins/eval/presets');
  }

  listProviders(): Promise<{ providers: DiscoveredProvider[] }> {
    return sendRequest<{ providers: DiscoveredProvider[] }>(
      this.requester,
      '/api/plugins/eval/providers',
    );
  }

  listRuns(limit = 30): Promise<{ runs: EvalRunRecord[] }> {
    return sendRequest<{ runs: EvalRunRecord[] }>(
      this.requester,
      `/api/plugins/eval/runs?limit=${encodeURIComponent(String(limit))}`,
    );
  }

  getRunDetail(runId: string): Promise<{ run: EvalRunRecord; units: EvalUnitRecord[] }> {
    return sendRequest<{ run: EvalRunRecord; units: EvalUnitRecord[] }>(
      this.requester,
      `/api/plugins/eval/runs/${encodeURIComponent(runId)}`,
    );
  }

  startRun(input: StartEvalRunInput): Promise<{ run: EvalRunRecord }> {
    return sendRequest<{ run: EvalRunRecord }>(this.requester, '/api/plugins/eval/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  triggerRun(runId: string): Promise<{ run: EvalRunRecord }> {
    return sendRequest<{ run: EvalRunRecord }>(
      this.requester,
      `/api/plugins/eval/runs/${encodeURIComponent(runId)}/start`,
      { method: 'POST' },
    );
  }

  cancelRun(runId: string): Promise<{ run: EvalRunRecord }> {
    return sendRequest<{ run: EvalRunRecord }>(
      this.requester,
      `/api/plugins/eval/runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST' },
    );
  }

  getReport(runId: string): Promise<{ report: EvalRunReport }> {
    return sendRequest<{ report: EvalRunReport }>(
      this.requester,
      `/api/plugins/eval/runs/${encodeURIComponent(runId)}/report`,
    );
  }

  applyProfile(
    runId: string,
    input: {
      tier: 'cost_efficient' | 'high_performance';
      confirm: boolean;
      preserveExisting?: boolean;
    },
  ): Promise<{ applied: AppliedProfileRecord }> {
    return sendRequest<{ applied: AppliedProfileRecord }>(
      this.requester,
      `/api/plugins/eval/runs/${encodeURIComponent(runId)}/apply-profiles`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }

  listAppliedProfiles(): Promise<{ history: AppliedProfileRecord[] }> {
    return sendRequest<{ history: AppliedProfileRecord[] }>(
      this.requester,
      '/api/plugins/eval/applied-profiles',
    );
  }
}
