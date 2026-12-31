import type { EventSource as EventSourceInstance } from 'eventsource';
import type { DeviceMaintenance, PierEvent } from '@ai-pier/core';
import {
  isNonNegativeSafeInt,
  parseCatalogPatchEvent,
  parseDeviceStatusChangedEvent,
  parseLivePatchEvent,
  parseWorkspacePermissionDefaultChangedEvent,
} from '@ai-pier/core/catalog-delta';
import { PierClientError } from './transport.ts';
import type { PierReadyMeta, PierSubscriptionOptions } from './workspace-client.ts';

const RAW_NON_200_PATTERN = /^Non-200 status code \((\d+)\)/i;

/**
 * Normalize EventSource transport errors so raw English library diagnostics
 * like `Non-200 status code (401)` are never surfaced directly to users.
 */
export function normalizeStreamErrorMessage(
  message: string | undefined,
  status: number | undefined,
): string {
  const raw = typeof message === 'string' ? message.trim() : '';
  const match = RAW_NON_200_PATTERN.exec(raw);
  const code = status ?? (match ? Number(match[1]) : undefined);
  if (code === 401 || code === 403) {
    return `授权已失效，请刷新或重新登录（HTTP ${code}）`;
  }
  if (code === 502 || code === 503 || code === 504) {
    return `事件服务暂时不可用（HTTP ${code}）`;
  }
  if (match && code) {
    return `事件连接异常（HTTP ${code}）`;
  }
  return raw || '事件连接中断';
}

export function openPierEventStream(params: {
  base: string;
  token: string;
  getToken?: () => string;
  transport: typeof fetch;
  onEvent: (event: PierEvent) => void;
  options: PierSubscriptionOptions;
}): () => void {
  const { base, transport, onEvent, options, getToken } = params;
  const url = new URL(base + '/api/events', globalThis.location?.href);
  if (options.after !== undefined) url.searchParams.set('after', String(options.after));
  if (options.session) url.searchParams.set('session', options.session);

  let activeToken = getToken ? getToken() : params.token;
  let refreshInFlight: Promise<string | undefined> | undefined;

  async function refreshTokenOnce(): Promise<string | undefined> {
    if (!options.onTokenExpired) return undefined;
    if (!refreshInFlight) {
      refreshInFlight = Promise.resolve()
        .then(() => options.onTokenExpired!())
        .then((next) => (typeof next === 'string' && next.trim() ? next.trim() : undefined))
        .catch((error: unknown) => {
          if (error instanceof PierClientError && error.status === 401) return undefined;
          throw error;
        })
        .finally(() => {
          refreshInFlight = undefined;
        });
    }
    return refreshInFlight;
  }

  let closed = false;
  let stream: EventSourceInstance | undefined;

  void import('eventsource').then(
    ({ EventSource }) => {
      if (closed) return;
      // EventSource drops the status when fetch rejects to request a retry.
      let gatewayStatus: number | undefined;
      const source = new EventSource(url, {
        fetch: async (input, init) => {
          gatewayStatus = undefined;
          if (getToken) {
            const latest = getToken();
            if (latest) activeToken = latest;
          }
          const send = (token: string) => {
            const headers = new Headers(init?.headers);
            if (token) headers.set('Authorization', 'Bearer ' + token);
            return transport(input, { ...init, headers, redirect: 'error' });
          };
          const attemptedToken = activeToken;
          let response = await send(attemptedToken);
          if (response.status === 401 && options.onTokenExpired) {
            await response.body?.cancel();
            const synced = getToken ? getToken() : undefined;
            let refreshed: string | undefined;
            if (synced && synced !== attemptedToken) {
              refreshed = synced;
            } else {
              try {
                refreshed = await refreshTokenOnce();
              } catch (refreshError) {
                if (
                  refreshError instanceof PierClientError &&
                  (refreshError.status === 502 ||
                    refreshError.status === 503 ||
                    refreshError.status === 504)
                ) {
                  gatewayStatus = refreshError.status;
                }
                throw refreshError;
              }
            }
            if (refreshed && refreshed !== attemptedToken) {
              activeToken = refreshed;
              response = await send(activeToken);
            } else {
              return new Response(null, { status: 401, statusText: 'Unauthorized' });
            }
          }
          // A temporary gateway outage interrupts this read-only subscription. Use EventSource's
          // own reconnect timer and Last-Event-ID; other HTTP errors retain its terminal semantics.
          if (response.status === 502 || response.status === 503 || response.status === 504) {
            gatewayStatus = response.status;
            await response.body?.cancel();
            throw new Error(`事件服务暂时不可用（HTTP ${response.status}）`);
          }
          return response;
        },
      });
      stream = source;

      source.addEventListener('pier', (e) => onEvent(JSON.parse(e.data) as PierEvent));
      source.addEventListener('plugin', (e) =>
        options.onPluginEvent?.(JSON.parse(e.data) as PierEvent),
      );
      source.addEventListener('maintenance', (e) => {
        const { notice } = JSON.parse(e.data) as { notice: DeviceMaintenance | null };
        options.onMaintenance?.(notice ?? undefined);
      });
      source.addEventListener('catalog.patch', (e) => {
        try {
          const patch = parseCatalogPatchEvent(JSON.parse(e.data));
          if (patch) {
            if (options.onCatalogPatch) {
              options.onCatalogPatch(patch);
            } else {
              options.onCatalog?.(patch.revision);
            }
          }
        } catch {
          // Malformed SSE frame is ignored without advancing client cursor.
        }
      });
      source.addEventListener('catalog', (e) => {
        try {
          const { revision } = JSON.parse(e.data) as { revision: unknown };
          if (isNonNegativeSafeInt(revision)) options.onCatalog?.(revision);
        } catch {
          // Malformed SSE frame is ignored.
        }
      });
      source.addEventListener('workspace.permission-default.changed', (e) => {
        try {
          const parsed = parseWorkspacePermissionDefaultChangedEvent(JSON.parse(e.data));
          if (parsed) options.onPermissionDefaultChanged?.(parsed);
        } catch {
          // Malformed permission-default event frame is ignored.
        }
      });
      source.addEventListener('device.status', (e) => {
        try {
          const parsed = parseDeviceStatusChangedEvent(JSON.parse(e.data));
          if (parsed) options.onDeviceStatus?.(parsed);
        } catch {
          // Malformed device.status event frame is ignored.
        }
      });
      source.addEventListener('live.patch', (e) => {
        try {
          const parsed = parseLivePatchEvent(JSON.parse(e.data));
          if (parsed) options.onLivePatch?.(parsed);
        } catch {
          // Malformed live.patch event frame is ignored.
        }
      });
      source.addEventListener('heartbeat', () => options.onHeartbeat?.());
      for (const type of ['ready', 'reset']) {
        source.addEventListener(type, (e) => {
          let catalogRevision: number | undefined;
          let permissionDefaultRevision: number | undefined;
          if (typeof e.data === 'string' && e.data) {
            try {
              const parsed = JSON.parse(e.data) as {
                catalogRevision?: unknown;
                permissionDefaultRevision?: unknown;
              };
              if (isNonNegativeSafeInt(parsed.catalogRevision)) {
                catalogRevision = parsed.catalogRevision;
              }
              if (isNonNegativeSafeInt(parsed.permissionDefaultRevision)) {
                permissionDefaultRevision = parsed.permissionDefaultRevision;
              }
            } catch {
              // Legacy servers or empty payloads omit structured ready metadata.
            }
          }
          const meta: PierReadyMeta | undefined =
            catalogRevision !== undefined || permissionDefaultRevision !== undefined
              ? {
                  ...(catalogRevision !== undefined ? { catalogRevision } : {}),
                  ...(permissionDefaultRevision !== undefined ? { permissionDefaultRevision } : {}),
                }
              : undefined;
          options.onReady?.(Number(e.lastEventId), type === 'reset', meta);
        });
      }
      source.onerror = (e) => {
        const status = e.code ?? gatewayStatus;
        options.onError?.(
          normalizeStreamErrorMessage(e.message, status),
          source.readyState === EventSource.CLOSED,
          status,
        );
      };
    },
    (error) => {
      if (!closed) {
        options.onError?.(
          normalizeStreamErrorMessage(
            error instanceof Error ? error.message : String(error),
            undefined,
          ),
          true,
          undefined,
        );
      }
    },
  );
  return () => {
    closed = true;
    stream?.close();
  };
}
