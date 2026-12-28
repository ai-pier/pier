import type { Operation } from './index.ts';

export const SEND_IN_PROGRESS_CODE = 'send_in_progress';

export type ActiveOperationDeliveryMode = 'start' | 'steer' | 'queue';

export interface SendInProgressActiveOperation {
  /** Present only when `sameOperation === true` or caller is authorized to see it. */
  operationId?: string;
  /** True when the incoming `requestId` matches the active `submitted` operation. */
  sameOperation: boolean;
  /** True when the active operation is verified live in-flight on a lock/lease holder. */
  inFlight?: boolean;
  /** Operation kind when known (e.g. `'message'`, `'fork'`, `'interrupt'`). */
  kind?: Operation['kind'];
  /** Delivery mode of the active send when known (`'start' | 'steer' | 'queue'`). */
  deliveryMode?: ActiveOperationDeliveryMode;
  /** ISO-8601 timestamp when the active operation started. */
  startedAt?: string;
  /** Non-negative milliseconds elapsed since `startedAt`. */
  elapsedMs?: number;
}

export interface SendInProgressDetails {
  activeOperation: SendInProgressActiveOperation;
}

const VALID_DELIVERY_MODES = new Set<ActiveOperationDeliveryMode>(['start', 'steer', 'queue']);
const VALID_KINDS = new Set<Operation['kind']>([
  'message',
  'fork',
  'interrupt',
  'approval',
  'question',
]);

export function parseSendInProgressDetails(details: unknown): SendInProgressDetails | undefined {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const raw = (details as Record<string, unknown>).activeOperation;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.sameOperation !== 'boolean') return undefined;

  const operationId =
    typeof candidate.operationId === 'string' && candidate.operationId.trim()
      ? candidate.operationId.trim()
      : undefined;
  const inFlight = typeof candidate.inFlight === 'boolean' ? candidate.inFlight : undefined;
  const kind =
    typeof candidate.kind === 'string' && VALID_KINDS.has(candidate.kind as Operation['kind'])
      ? (candidate.kind as Operation['kind'])
      : undefined;
  const deliveryMode =
    typeof candidate.deliveryMode === 'string' &&
    VALID_DELIVERY_MODES.has(candidate.deliveryMode as ActiveOperationDeliveryMode)
      ? (candidate.deliveryMode as ActiveOperationDeliveryMode)
      : undefined;
  const startedAt =
    typeof candidate.startedAt === 'string' && candidate.startedAt.trim()
      ? candidate.startedAt.trim()
      : undefined;
  const elapsedMs =
    typeof candidate.elapsedMs === 'number' &&
    Number.isFinite(candidate.elapsedMs) &&
    candidate.elapsedMs >= 0
      ? Math.round(candidate.elapsedMs)
      : undefined;

  return {
    activeOperation: {
      ...(operationId !== undefined ? { operationId } : {}),
      sameOperation: candidate.sameOperation,
      ...(inFlight !== undefined ? { inFlight } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(deliveryMode !== undefined ? { deliveryMode } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    },
  };
}

export function isSameOperationInProgressDetails(details: unknown): boolean {
  return parseSendInProgressDetails(details)?.activeOperation.sameOperation === true;
}

export function isSameOperationInFlightDetails(details: unknown): boolean {
  const active = parseSendInProgressDetails(details)?.activeOperation;
  return active?.sameOperation === true && active.inFlight === true;
}
