const ERROR_REASON_MAX_CHARS = 120;

const NETWORK_ERROR_PATTERN =
  /failed to fetch|load failed|networkerror|err_network|network connection (was lost|interrupted)|the network connection was lost/i;

/**
 * Transport-level connectivity failures only. Errors carrying an HTTP status
 * are server responses and must keep their own message/toast.
 */
export function isNetworkError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  if (typeof candidate.status === 'number') return false;
  if (candidate.code === 'ERR_NETWORK') return true;
  if (candidate.name === 'NetworkError') return true;
  const message = err instanceof Error ? err.message : candidate.message;
  return typeof message === 'string' && NETWORK_ERROR_PATTERN.test(message);
}

type MatterErrorSource = 'query' | 'action';

export interface MatterErrorTitle {
  zh: string;
  en: string;
}

export interface MatterErrorState {
  id: number;
  source: MatterErrorSource;
  title: MatterErrorTitle;
  message: string;
  rawError?: unknown;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if ('status' in err && typeof (err as { status?: unknown }).status === 'number') {
    return false;
  }
  const name = 'name' in err ? String((err as { name?: unknown }).name ?? '') : '';
  if (name === 'AbortError' || name === 'CancelledError') return true;
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  if (code === 'ABORT_ERR' || code === 'ERR_CANCELED') return true;
  if (
    err instanceof Error &&
    /\b(signal is aborted|user aborted a request|request aborted)\b/i.test(err.message)
  ) {
    return true;
  }
  return false;
}

export function sanitizeErrorReason(err: unknown, isEn: boolean): string {
  let raw = '';
  let status: number | undefined;
  if (err && typeof err === 'object' && 'status' in err) {
    const s = (err as { status?: unknown }).status;
    if (typeof s === 'number' && Number.isFinite(s) && s > 0) status = s;
  }
  if (err instanceof Error) {
    raw = err.message ?? '';
  } else if (typeof err === 'string') {
    raw = err;
  } else if (err && typeof err === 'object' && 'message' in err) {
    raw = String((err as { message?: unknown }).message ?? '');
  }

  const trimmedRaw = raw.trim();
  if (
    !status &&
    /^(failed to fetch|load failed|networkerror\b|the network connection was lost)/i.test(
      trimmedRaw,
    )
  ) {
    return isEn ? 'Network connection interrupted' : '网络连接中断，请检查服务状态';
  }

  const cleaned = trimmedRaw
    .split(/\r?\n/)[0]
    .replace(/<[^>]*>/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:token|access_token|secret|password|key)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const text = cleaned || (status ? `HTTP ${status}` : '');
  if (!text) return '';
  if (text.length <= ERROR_REASON_MAX_CHARS) return text;
  return `${text.slice(0, ERROR_REASON_MAX_CHARS - 1).trimEnd()}…`;
}
