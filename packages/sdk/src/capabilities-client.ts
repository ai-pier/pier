import {
  sanitizeCapabilityOverviewResponse,
  sanitizeChannelOverviewResponse,
  sanitizeExtensionSummaryResponse,
  sanitizeScheduleOverviewResponse,
  sanitizeUsageOverviewResponse,
  type CapabilityOverviewResponse,
  type ChannelOverviewResponse,
  type ExtensionSummaryResponse,
  type ScheduleOverviewResponse,
  type UsageOverviewResponse,
} from '@ai-pier/core/plugin';

type RequestFn = <T>(path: string, init: RequestInit) => Promise<T>;

export async function readCapabilityOverviewRequest(
  request: RequestFn,
  options: { signal?: AbortSignal } = {},
): Promise<CapabilityOverviewResponse> {
  const res = await request<CapabilityOverviewResponse>('/api/capabilities/overview', {
    signal: options.signal,
  });
  return sanitizeCapabilityOverviewResponse(res);
}

export async function readScheduleOverviewRequest(
  request: RequestFn,
  options: { signal?: AbortSignal } = {},
): Promise<ScheduleOverviewResponse> {
  const res = await request<ScheduleOverviewResponse>('/api/capabilities/schedules', {
    signal: options.signal,
  });
  return sanitizeScheduleOverviewResponse(res);
}

export async function readChannelOverviewRequest(
  request: RequestFn,
  options: { signal?: AbortSignal } = {},
): Promise<ChannelOverviewResponse> {
  const res = await request<ChannelOverviewResponse>('/api/capabilities/channels', {
    signal: options.signal,
  });
  return sanitizeChannelOverviewResponse(res);
}

export async function readUsageOverviewRequest(
  request: RequestFn,
  options: { signal?: AbortSignal } = {},
): Promise<UsageOverviewResponse> {
  const res = await request<UsageOverviewResponse>('/api/capabilities/usage', {
    signal: options.signal,
  });
  return sanitizeUsageOverviewResponse(res);
}

export async function readExtensionSummariesRequest(
  request: RequestFn,
  options: { signal?: AbortSignal } = {},
): Promise<ExtensionSummaryResponse> {
  const res = await request<ExtensionSummaryResponse>('/api/capabilities/summaries', {
    signal: options.signal,
  });
  return sanitizeExtensionSummaryResponse(res);
}
