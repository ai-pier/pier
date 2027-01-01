import { PierError, type SourceIssueSeverity } from '@ai-pier/core';

const MAX_WIRE_ERROR_MESSAGE_CHARS = 16_384;
const MAX_WIRE_ERROR_DETAILS_BYTES = 256 * 1024;

const BROKER_DETACHED_TAG = Symbol.for('ai-pier.broker_detached');
const BROKER_PRE_DELIVERY_DETACHED_TAG = Symbol.for('ai-pier.broker_pre_delivery_detached');

export const BROKER_DETACHED_MESSAGE = '服务正在重启，操作已交由托管运行时继续处理，请查询原回执。';
export const BROKER_PRE_DELIVERY_DETACHED_MESSAGE =
  '运行时托管连接正在分离或尚未发送请求，请稍后重试。';

/**
 * Definite pre-delivery or read-only broker detachment (`503 broker_detached`).
 * Thrown when the client is already detaching before writing to the UDS socket,
 * or when any read-only RPC (`lookup`, `read`, `list`, `status`, etc.) loses
 * the broker link. Never implies `delivery_unknown`.
 */
export class BrokerPreDeliveryDetachedError extends PierError {
  readonly [BROKER_PRE_DELIVERY_DETACHED_TAG] = true;
  static override [Symbol.hasInstance](value: unknown) {
    return (
      value instanceof PierError &&
      Boolean(
        (value as { [BROKER_PRE_DELIVERY_DETACHED_TAG]?: boolean })[
          BROKER_PRE_DELIVERY_DETACHED_TAG
        ],
      )
    );
  }
  constructor(message = BROKER_PRE_DELIVERY_DETACHED_MESSAGE) {
    super('broker_detached', message, 503);
    this.name = 'BrokerPreDeliveryDetachedError';
  }
}

/**
 * In-flight write detachment (`502 delivery_unknown`).
 * Thrown ONLY when a write RPC (`send`, `create`, `fork`, `interrupt`,
 * `decideApproval`, `answerQuestion`, `setPermissionMode`) had already been
 * written to the UDS socket and the link detached before a reply arrived.
 */
export class BrokerDetachedError extends PierError {
  readonly [BROKER_DETACHED_TAG] = true;
  static override [Symbol.hasInstance](value: unknown) {
    return (
      value instanceof PierError &&
      Boolean((value as { [BROKER_DETACHED_TAG]?: boolean })[BROKER_DETACHED_TAG])
    );
  }
  constructor() {
    super('delivery_unknown', BROKER_DETACHED_MESSAGE, 502);
    this.name = 'BrokerDetachedError';
  }
}

function boundWireErrorMessage(message: string): string {
  if (message.length <= MAX_WIRE_ERROR_MESSAGE_CHARS) return message;
  return message.slice(0, MAX_WIRE_ERROR_MESSAGE_CHARS - 1) + '…';
}

function sanitizeWireErrorDetails(details: unknown): unknown {
  if (details === undefined) return undefined;
  try {
    const encoded = JSON.stringify(details);
    if (encoded === undefined) return undefined;
    if (Buffer.byteLength(encoded, 'utf8') > MAX_WIRE_ERROR_DETAILS_BYTES) return undefined;
    return details;
  } catch {
    return undefined;
  }
}

export function serializePierError(error: unknown) {
  if (!(error instanceof PierError)) {
    return { code: 'runtime_unavailable', message: '运行时调用失败。', status: 502 };
  }
  const safeDetails = sanitizeWireErrorDetails(error.details);
  return {
    code: error.code,
    message: boundWireErrorMessage(error.message),
    status: error.status,
    ...(error.severity ? { severity: error.severity } : {}),
    ...(safeDetails !== undefined ? { details: safeDetails } : {}),
  };
}

export type WireError = {
  code: string;
  message: string;
  status: number;
  severity?: SourceIssueSeverity;
  details?: unknown;
};

export function deserializePierError(error: WireError) {
  const severity: SourceIssueSeverity | undefined =
    error.severity === 'warning' || error.severity === 'error' ? error.severity : undefined;
  return new PierError(error.code, error.message, error.status, severity, error.details);
}
