import { QuotaClient } from '../quota-client.ts';
import { resolveUsageClient, type UsageClientLike } from './format.ts';

const clients = new WeakMap<object, QuotaClient>();
/** Shared authenticated transport identity enables front-end in-flight deduplication. */
export function resolveQuotaClient(input: {
  client?: UsageClientLike;
  hubOrigin?: string;
  token?: string;
  fetch?: typeof fetch;
}): QuotaClient {
  if (
    input.client &&
    input.hubOrigin === undefined &&
    input.token === undefined &&
    input.fetch === undefined
  ) {
    const existing = clients.get(input.client);
    if (existing) return existing;
    const client = new QuotaClient(resolveUsageClient(input));
    clients.set(input.client, client);
    return client;
  }
  return new QuotaClient(resolveUsageClient(input));
}
