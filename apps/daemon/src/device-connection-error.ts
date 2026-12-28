import type { DeviceConnectionError } from '@ai-pier/core';
import { clampSingleLine, redactDiagnosticText } from './diagnostic-redaction.ts';

const TLS_UNTRUSTED_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_SELF_SIGNED_CERT_IN_CHAIN',
  'hub_missing_cert',
]);

const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ERR_SOCKET_TIMEOUT', 'ECONNABORTED']);
const DNS_FAILED_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN']);
const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'EPIPE',
]);

const PIN_MISMATCH_HINT =
  '在汇总中心执行 `pier pair-code --command` 或网页「设备」生成一键接入码，在本机原地重跑即可刷新指纹（普通采集节点不丢会话；若为本地 Hub 上行模式请附加 `--keep-local-hub`，原有上行策略将自动保留）。';
const TLS_UNTRUSTED_HINT =
  '请使用汇总中心生成的带 `--pin` 一键接入命令重新配对，或先在本机信任汇总中心的 HTTPS 证书。';
const TIMEOUT_HINT = '请检查内网连通性、VPN 或防火墙设置，并确认汇总中心端口可访问。';
const DNS_FAILED_HINT = '请检查汇总中心域名拼写、本机 DNS 或内网解析配置。';
const UNREACHABLE_HINT = '请确认汇总中心服务已启动且当前网络可到达目标地址与端口。';
const REVOKED_HINT =
  '该设备配对已被汇总中心移除，可执行 `pier leave-device` 清理本地状态后重新配对。';

function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { code?: unknown; cause?: unknown };
  if (typeof record.code === 'string' && record.code.trim()) {
    return record.code.trim();
  }
  if (record.cause && typeof record.cause === 'object') {
    const causeCode = (record.cause as { code?: unknown }).code;
    if (typeof causeCode === 'string' && causeCode.trim()) {
      return causeCode.trim();
    }
  }
  return undefined;
}

function extractRawMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string') return msg;
  }
  return '';
}

/** Sanitize a Hub/Uplink origin to protocol + host + port only (never userinfo, query, or fragment). */
export function sanitizeConnectionOrigin(origin?: string): string | undefined {
  if (!origin) return undefined;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function sanitizeConnectionErrorText(raw: string, maxChars = 180): string {
  if (!raw) return '';
  const stripped = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>')
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic <redacted>')
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, '$1<redacted>@')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#'"]+/gi, '$1?<redacted>')
    .replace(
      /(\b(?:token|password|passwd|secret|authorization|auth|api[_-]?key|code|pin)\s*[:=]\s*)[^\s&;,'"()]+/gi,
      '$1<redacted>',
    );
  return clampSingleLine(redactDiagnosticText(stripped), maxChars);
}

function formatOriginSuffix(origin?: string): string {
  const safe = sanitizeConnectionOrigin(origin);
  return safe ? `（${safe}）` : '';
}

export function deviceConnectionErrorFromHttpStatus(
  statusCode: number,
  origin?: string,
  now = new Date().toISOString(),
): DeviceConnectionError {
  const suffix = formatOriginSuffix(origin);
  if (statusCode === 401) {
    return {
      code: 'hub_revoked',
      message: `设备配对凭证已被汇总中心拒绝或移除${suffix}。`,
      hint: REVOKED_HINT,
      at: now,
      httpStatus: 401,
    };
  }
  const detail = statusCode > 0 ? `HTTP ${statusCode}` : '未知状态码';
  return {
    code: 'hub_connect_failed',
    message: `连接汇总中心失败${suffix}：握手返回非预期响应（${detail}）。`,
    hint: UNREACHABLE_HINT,
    at: now,
    ...(statusCode > 0 && { httpStatus: statusCode }),
  };
}

export function classifyDeviceConnectionError(
  error: unknown,
  origin?: string,
  now = new Date().toISOString(),
): DeviceConnectionError {
  const code = extractErrorCode(error);
  const rawMessage = extractRawMessage(error);
  const suffix = formatOriginSuffix(origin);

  if (code === 'hub_pin_mismatch') {
    return {
      code: 'hub_pin_mismatch',
      message: `汇总中心 TLS 证书指纹已变更（本机固定了旧指纹，出于安全已拒绝连接）${suffix}。`,
      hint: PIN_MISMATCH_HINT,
      at: now,
    };
  }

  if (code && TLS_UNTRUSTED_CODES.has(code)) {
    return {
      code: 'hub_tls_untrusted',
      message: `汇总中心 TLS 证书不受本机信任或校验失败${suffix}。`,
      hint: TLS_UNTRUSTED_HINT,
      at: now,
    };
  }

  if (
    (code && TIMEOUT_CODES.has(code)) ||
    /handshakeTimeout|Opening handshake has timed out|timed out/i.test(rawMessage)
  ) {
    return {
      code: 'hub_timeout',
      message: `连接汇总中心超时${suffix}。`,
      hint: TIMEOUT_HINT,
      at: now,
    };
  }

  if (code && DNS_FAILED_CODES.has(code)) {
    return {
      code: 'hub_dns_failed',
      message: `无法解析汇总中心域名${suffix}。`,
      hint: DNS_FAILED_HINT,
      at: now,
    };
  }

  if (code && UNREACHABLE_CODES.has(code)) {
    return {
      code: 'hub_unreachable',
      message: `无法到达汇总中心服务${suffix}。`,
      hint: UNREACHABLE_HINT,
      at: now,
    };
  }

  const summary = sanitizeConnectionErrorText(rawMessage);
  return {
    code: 'hub_connect_failed',
    message: summary ? `连接汇总中心失败${suffix}：${summary}` : `连接汇总中心失败${suffix}。`,
    hint: UNREACHABLE_HINT,
    at: now,
  };
}
