import { z } from 'zod';
import { PierError, type Detail } from '@ai-pier/core';
import type { Matter, MatterDelegation } from './model.ts';

export const stallWatchdogLimits = {
  maxTimeoutMs: 86_400_000,
  defaultEscalationAlerts: 2,
  maxEscalationAlerts: 10,
} as const;

export const stallTimeoutPresetsMs = [0, 600_000, 1_200_000, 1_800_000, 3_600_000] as const;

export const stallProgressKinds = [
  'created',
  'reply',
  'turn_completed',
  'note',
  'input',
  'resumed',
  'checklist',
] as const;
export type StallProgressKind = (typeof stallProgressKinds)[number];

export interface DelegationStallWatchdogState {
  lastProgressAt: string;
  lastProgressKind?: StallProgressKind;
  lastSubstantiveReplyId?: string;
  lastSubstantiveReplyLen?: number;
  alertCount: number;
  lastAlertAt?: string;
  dedupeKey?: string;
}

const storedStallWatchdogSchema = z.object({
  lastProgressAt: z.string().min(1),
  lastProgressKind: z.enum(stallProgressKinds).optional(),
  lastSubstantiveReplyId: z.string().min(1).optional(),
  lastSubstantiveReplyLen: z.number().int().nonnegative().optional(),
  alertCount: z.number().int().nonnegative(),
  lastAlertAt: z.string().min(1).optional(),
  dedupeKey: z.string().min(1).optional(),
});

export function clampDefaultStallTimeoutMs(value: number | null | undefined, fallback = 0): number {
  if (value === undefined) return fallback;
  if (value === null) return 0;
  if (!Number.isInteger(value) || value < 0 || value > stallWatchdogLimits.maxTimeoutMs) {
    throw new PierError(
      'invalid_request',
      `无进展巡检超时（defaultStallTimeoutMs）必须是 0 到 ${stallWatchdogLimits.maxTimeoutMs} 的整数毫秒值。`,
      400,
    );
  }
  return value;
}

export function clampDelegationStallTimeoutMs(
  value: number | null | undefined,
  fallback?: number,
): number | undefined {
  if (value === undefined) return fallback;
  if (value === null) return undefined;
  if (!Number.isInteger(value) || value < 0 || value > stallWatchdogLimits.maxTimeoutMs) {
    throw new PierError(
      'invalid_request',
      `无进展巡检超时（stallTimeoutMs）必须是 0 到 ${stallWatchdogLimits.maxTimeoutMs} 的整数毫秒值。`,
      400,
    );
  }
  return value;
}

export function clampStallEscalationAlerts(
  value: number | null | undefined,
  fallback?: number,
): number | undefined {
  if (value === undefined) return fallback;
  if (value === null) return undefined;
  if (!Number.isInteger(value) || value < 0 || value > stallWatchdogLimits.maxEscalationAlerts) {
    throw new PierError(
      'invalid_request',
      `无进展升级阈值（stallEscalationAlerts）必须是 0 到 ${stallWatchdogLimits.maxEscalationAlerts} 的整数。`,
      400,
    );
  }
  return value;
}

export function parseStallTimeoutDuration(
  raw: string,
  options?: { allowInherit?: boolean },
): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new PierError('invalid_request', '无进展巡检超时不能为空。', 400);
  }
  if (options?.allowInherit && (trimmed === 'inherit' || trimmed === 'default')) {
    return null;
  }
  if (trimmed === 'off' || trimmed === 'none' || trimmed === '0') {
    return 0;
  }
  if (/^\d+$/.test(trimmed)) {
    return clampDefaultStallTimeoutMs(Number(trimmed));
  }
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/.exec(trimmed);
  if (!match) {
    throw new PierError(
      'invalid_request',
      '无效的超时格式，支持毫秒整数（如 600000）或时长（如 30s、10m、20m、1h、off）。',
      400,
    );
  }
  const num = Number(match[1]);
  const unit = match[2];
  const factor = unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 3_600_000;
  const ms = Math.round(num * factor);
  return clampDefaultStallTimeoutMs(ms);
}

export function formatStallDuration(ms: number, isEn = false): string {
  const safeMs = Math.max(0, Math.round(ms));
  if (safeMs < 1_000) return `${safeMs}ms`;
  const totalSeconds = Math.round(safeMs / 1_000);
  if (totalSeconds < 60) {
    return isEn ? `${totalSeconds}s` : `${totalSeconds} 秒`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remainSeconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    if (remainSeconds === 0 || totalMinutes >= 5) {
      return isEn ? `${totalMinutes}m` : `${totalMinutes} 分钟`;
    }
    return isEn ? `${totalMinutes}m ${remainSeconds}s` : `${totalMinutes} 分 ${remainSeconds} 秒`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remainMinutes = totalMinutes % 60;
  if (remainMinutes === 0) {
    return isEn ? `${hours}h` : `${hours} 小时`;
  }
  return isEn ? `${hours}h ${remainMinutes}m` : `${hours} 小时 ${remainMinutes} 分钟`;
}

export function resolveEffectiveStallTimeoutMs(
  delegation: Pick<MatterDelegation, 'stallTimeoutMs'>,
  matter?: Pick<Matter, 'policy'>,
): number {
  if (delegation.stallTimeoutMs !== undefined) {
    return delegation.stallTimeoutMs;
  }
  return matter?.policy.defaultStallTimeoutMs ?? 0;
}

export function resolveEffectiveEscalationAlerts(
  matter?: Pick<Matter, 'policy'>,
  fallback: number = stallWatchdogLimits.defaultEscalationAlerts,
): number {
  return matter?.policy.stallEscalationAlerts ?? fallback;
}

export function parseStoredStallWatchdog(
  raw: string | null | undefined,
): DelegationStallWatchdogState | undefined {
  if (!raw) return undefined;
  try {
    const parsed = storedStallWatchdogSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function initialStallWatchdogState(
  nowIso: string,
  kind: StallProgressKind = 'created',
): DelegationStallWatchdogState {
  return {
    lastProgressAt: nowIso,
    lastProgressKind: kind,
    alertCount: 0,
  };
}

export function advanceStallProgress(
  previous: DelegationStallWatchdogState | undefined,
  nowIso: string,
  kind: StallProgressKind,
  extra?: { replyId?: string; replyLen?: number },
): DelegationStallWatchdogState {
  const replyId = extra?.replyId ?? previous?.lastSubstantiveReplyId;
  const replyLen = extra?.replyLen ?? previous?.lastSubstantiveReplyLen;
  return {
    lastProgressAt: nowIso,
    lastProgressKind: kind,
    ...(replyId !== undefined && { lastSubstantiveReplyId: replyId }),
    ...(replyLen !== undefined && { lastSubstantiveReplyLen: replyLen }),
    alertCount: 0,
  };
}

/**
 * Inspect session history for genuine substantive assistant text progress.
 * Pure tool-call notices, provisional streams, empty messages, and activity heartbeats
 * are ignored so empty spin loops cannot indefinitely extend the stall deadline.
 */
export function inspectSubstantiveProgress(
  detail: Detail | undefined,
  previous: DelegationStallWatchdogState | undefined,
): {
  advanced: boolean;
  replyId?: string;
  replyLen?: number;
  at?: string;
} {
  if (!detail) return { advanced: false };
  const latest = detail.messages.findLast(
    (m) => m.role === 'assistant' && !m.provisional && !m.presentation && m.text.trim().length > 0,
  );
  if (!latest) return { advanced: false };
  const replyLen = latest.text.trim().length;
  const replyId = latest.id;
  if (!previous?.lastSubstantiveReplyId) {
    const msgTime = latest.at ? Date.parse(latest.at) : Number.NaN;
    const baselineTime = previous?.lastProgressAt
      ? Date.parse(previous.lastProgressAt)
      : Number.NaN;
    const isNewer =
      !Number.isNaN(msgTime) && !Number.isNaN(baselineTime)
        ? msgTime > baselineTime
        : Number.isNaN(msgTime);
    return {
      advanced: isNewer,
      replyId,
      replyLen,
      ...(latest.at && { at: latest.at }),
    };
  }
  const advanced =
    replyId !== previous.lastSubstantiveReplyId ||
    replyLen > (previous.lastSubstantiveReplyLen ?? 0);
  return {
    advanced,
    replyId,
    replyLen,
    ...(latest.at && { at: latest.at }),
  };
}
