export const RECOVERY_BACKOFF_SCHEDULE_MS = [500, 1000, 2000, 4000, 8000] as const;
export const RECOVERY_JITTER_RATIO = 0.2;
export const HIDDEN_BACKOFF_MULTIPLIER = 3;
export const MIN_RETRY_AFTER_MS = 500;
export const MAX_RETRY_AFTER_MS = 60_000;

export interface ComputeBackoffInput {
  readonly attempt: number;
  readonly retryAfterMs?: number;
  readonly hidden?: boolean;
  readonly random?: () => number;
}

export type ReadyzProbeOutcome =
  | {
      readonly ready: true;
      readonly status: 200;
      readonly instanceId?: string;
      readonly serverVersion?: string;
      readonly webBuildId?: string;
      readonly legacyFallback?: boolean;
    }
  | {
      readonly ready: false;
      readonly status: number;
      readonly maintenance: boolean;
      readonly retryAfterMs: number;
      readonly authStatus?: 401 | 403;
    };

/**
 * Parse an RFC 9110 `Retry-After` header (delta-seconds or HTTP-date) into clamped milliseconds.
 * Returns `0` when absent, malformed, or already in the past.
 */
export function parseRetryAfterHeader(
  rawHeader: string | null | undefined,
  nowMs = Date.now(),
): number {
  if (!rawHeader) return 0;
  const trimmed = rawHeader.trim();
  if (!trimmed) return 0;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(seconds * 1000)));
    }
    return 0;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - nowMs;
    if (delta > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(delta)));
    }
  }
  return 0;
}

/**
 * Compute capped exponential backoff (`0.5 -> 1 -> 2 -> 4 -> 8s`) with ±20% jitter,
 * honoring server `Retry-After` hints and slowing down when the tab is hidden.
 */
export function computeRecoveryDelayMs(input: ComputeBackoffInput): number {
  const index = Math.max(
    0,
    Math.min(Math.trunc(input.attempt), RECOVERY_BACKOFF_SCHEDULE_MS.length - 1),
  );
  const baseMs = RECOVERY_BACKOFF_SCHEDULE_MS[index] ?? 8000;
  const rng = input.random ?? Math.random;
  const rawSample = rng();
  const clampedSample = Number.isFinite(rawSample) ? Math.min(1, Math.max(0, rawSample)) : 0.5;
  const jitterFactor = 1 + (clampedSample * 2 - 1) * RECOVERY_JITTER_RATIO;
  const hiddenFactor = input.hidden ? HIDDEN_BACKOFF_MULTIPLIER : 1;
  const computedMs = Math.round(baseMs * jitterFactor * hiddenFactor);
  const retryAfterMs =
    typeof input.retryAfterMs === 'number' &&
    Number.isFinite(input.retryAfterMs) &&
    input.retryAfterMs > 0
      ? Math.min(MAX_RETRY_AFTER_MS, Math.round(input.retryAfterMs))
      : 0;
  return Math.max(computedMs, retryAfterMs);
}

function readCleanHeader(headers: Headers, name: string): string | undefined {
  const value = headers.get(name)?.trim();
  return value ? value : undefined;
}

/**
 * Validate a real `/readyz` response. Rejects maintenance markers, non-JSON 200 HTML
 * responses, and non-ready payloads so a maintenance or proxy page can never trigger false recovery.
 */
export async function parseReadyzResponse(response: Response): Promise<ReadyzProbeOutcome> {
  const retryAfterMs = parseRetryAfterHeader(response.headers.get('retry-after'));
  const maintenanceHeader = response.headers.get('x-pier-maintenance') === '1';
  const lifecycleState = response.headers.get('x-pier-lifecycle-state');
  const isMaintenance = maintenanceHeader || lifecycleState === 'draining';

  if (response.status === 401 || response.status === 403) {
    return {
      ready: false,
      status: response.status,
      maintenance: false,
      retryAfterMs,
      authStatus: response.status,
    };
  }

  if (response.status !== 200 || isMaintenance) {
    return {
      ready: false,
      status: response.status,
      maintenance: isMaintenance || response.status === 503,
      retryAfterMs,
    };
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    return {
      ready: false,
      status: response.status,
      maintenance: false,
      retryAfterMs,
    };
  }

  try {
    const parsed: unknown = await response.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ready: false, status: response.status, maintenance: false, retryAfterMs };
    }
    const record = parsed as { ok?: unknown; status?: unknown };
    if (record.ok === true && record.status === 'ready') {
      return {
        ready: true,
        status: 200,
        instanceId: readCleanHeader(response.headers, 'x-pier-instance-id'),
        serverVersion: readCleanHeader(response.headers, 'x-pier-server-version'),
        webBuildId: readCleanHeader(response.headers, 'x-pier-web-build'),
      };
    }
  } catch {
    return { ready: false, status: response.status, maintenance: false, retryAfterMs };
  }

  return { ready: false, status: response.status, maintenance: false, retryAfterMs };
}

/**
 * Legacy fallback validation for `/api/access/password/status` when an older daemon
 * does not yet expose `/readyz` (404). Still strictly requires JSON `{ enabled: boolean }`.
 */
export async function parsePasswordStatusFallbackResponse(
  response: Response,
): Promise<ReadyzProbeOutcome> {
  const retryAfterMs = parseRetryAfterHeader(response.headers.get('retry-after'));
  const maintenance = response.headers.get('x-pier-maintenance') === '1';
  if (response.status !== 200 || maintenance) {
    return {
      ready: false,
      status: response.status,
      maintenance: maintenance || response.status === 503,
      retryAfterMs,
    };
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    return { ready: false, status: response.status, maintenance: false, retryAfterMs };
  }
  try {
    const parsed: unknown = await response.json();
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as { enabled?: unknown }).enabled === 'boolean'
    ) {
      return {
        ready: true,
        status: 200,
        instanceId: readCleanHeader(response.headers, 'x-pier-instance-id'),
        webBuildId: readCleanHeader(response.headers, 'x-pier-web-build'),
        legacyFallback: true,
      };
    }
  } catch {
    return { ready: false, status: response.status, maintenance: false, retryAfterMs };
  }
  return { ready: false, status: response.status, maintenance: false, retryAfterMs };
}

/** Validate that a recovery navigation target stays strictly same-origin with no credentials. */
export function isSafeSameOriginUrl(candidateHref: string, currentOrigin: string): boolean {
  if (!candidateHref || /[\u0000-\u001f\u007f]/.test(candidateHref)) return false;
  try {
    const target = new URL(candidateHref);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
    if (target.username || target.password) return false;
    return target.origin === currentOrigin;
  } catch {
    return false;
  }
}
