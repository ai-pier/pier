import type { QuotaOwner, QuotaWindow } from '@ai-pier/core';
import type { HudQuotaWindow } from '@ai-pier/sdk';
import {
  classifyRuntimeArchetype,
  fnv1aHash,
  RUNTIME_ARCHETYPE_CATALOG,
  type RuntimeArchetypeId,
} from './character-identity.ts';

export type QuotaWindowHorizon = 'weekly' | 'five_hour' | 'daily' | 'monthly' | 'other';
export type QuotaTone = 'ok' | 'warn' | 'danger' | 'cooldown';

export interface NormalizedOwnerIdentity {
  runtimeKey: string;
  archetypeId: RuntimeArchetypeId;
  accentColor: string;
  ownerKind: 'runtime' | 'provider';
  title: string;
  sourceTag?: string;
}

const PROVIDER_PALETTE = [
  '#38bdf8',
  '#2dd4bf',
  '#a78bfa',
  '#f59e0b',
  '#ec4899',
  '#34d399',
] as const;

export const HORIZON_ORDER: Readonly<Record<QuotaWindowHorizon, number>> = {
  weekly: 0,
  five_hour: 1,
  daily: 2,
  monthly: 3,
  other: 4,
};

export function formatQuotaPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

export function formatQuotaResetText(
  win: Pick<HudQuotaWindow, 'resetInMs' | 'resetLabel'>,
  isEn: boolean,
): string | undefined {
  if (!win.resetLabel && win.resetInMs === undefined) return undefined;
  const raw = win.resetLabel?.trim() ?? '';
  if (
    (win.resetInMs !== undefined && win.resetInMs <= 0) ||
    raw === '即将重置' ||
    raw.toLowerCase() === 'resetting'
  ) {
    return isEn ? 'Resetting soon' : '即将重置';
  }
  if (!raw) return undefined;
  return isEn ? `Resets in ${raw}` : `${raw}后重置`;
}

export function classifyQuotaTone(percent: number | undefined, exhausted: boolean): QuotaTone {
  if (exhausted) return 'cooldown';
  if (percent !== undefined && percent <= 10) return 'danger';
  if (percent !== undefined && percent <= 30) return 'warn';
  return 'ok';
}

export function classifyWindowHorizon(id: string, label: string): QuotaWindowHorizon {
  const text = `${id} ${label}`.toLowerCase();
  if (/(weekly|7\s*d\b|7-day|7\s*day|\bweek\b|周)/.test(text)) return 'weekly';
  if (/(5\s*h\b|five[\s-]*hour|5[\s-]*hour|5\s*小时)/.test(text)) return 'five_hour';
  if (/(daily|24\s*h\b|1\s*d\b|日)/.test(text)) return 'daily';
  if (/(monthly|30\s*d\b|月)/.test(text)) return 'monthly';
  return 'other';
}

export function horizonDisplayLabel(
  horizon: QuotaWindowHorizon,
  rawLabel: string,
  poolName: string | undefined,
  isEn: boolean,
): string {
  if (horizon === 'weekly') return isEn ? 'Weekly' : '周额度';
  if (horizon === 'five_hour') return isEn ? '5h' : '5小时';
  if (horizon === 'daily') return isEn ? 'Daily' : '日额度';
  if (horizon === 'monthly') return isEn ? 'Monthly' : '月额度';
  if (poolName && rawLabel.startsWith(poolName)) {
    const rest = rawLabel
      .slice(poolName.length)
      .replace(/^[\s·:\-–]+/, '')
      .trim();
    if (rest) return rest;
  }
  return rawLabel;
}

export function extractPoolName(
  win: HudQuotaWindow,
  rawWin: QuotaWindow | undefined,
): string | undefined {
  if (rawWin?.modelMatch?.kind === 'group' && rawWin.modelMatch.groupId.trim()) {
    return rawWin.modelMatch.groupId.trim();
  }
  const sepIdx = win.label.indexOf('·');
  if (sepIdx > 0) {
    const prefix = win.label.slice(0, sepIdx).trim();
    const suffix = win.label.slice(sepIdx + 1).trim();
    if (prefix && classifyWindowHorizon('', suffix) !== 'other') return prefix;
  }
  const colonIdx = win.id.indexOf(':');
  if (colonIdx > 0) {
    const prefix = win.id.slice(0, colonIdx).trim();
    const suffix = win.id.slice(colonIdx + 1).trim();
    if (prefix && /[a-z]/i.test(prefix) && classifyWindowHorizon(suffix, '') !== 'other') {
      return prefix;
    }
  }
  return undefined;
}

export function formatShortPoolLabel(poolName: string): string {
  const cleaned = poolName
    .replace(/\bmodels?\b/gi, '')
    .replace(/\s+and\s+/gi, '/')
    .replace(/\s*&\s*/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return poolName.slice(0, 12);
  if (cleaned.length <= 12) return cleaned;
  return `${cleaned.slice(0, 11)}…`;
}

export function resolveOwnerIdentity(
  owner: QuotaOwner,
  accountLabel: string,
): NormalizedOwnerIdentity {
  if (owner.kind === 'provider') {
    const pid = owner.providerId.trim();
    const color = PROVIDER_PALETTE[fnv1aHash(pid.toLowerCase()) % PROVIDER_PALETTE.length]!;
    return {
      runtimeKey: `provider:${pid.toLowerCase()}`,
      archetypeId: 'custom',
      accentColor: color,
      ownerKind: 'provider',
      title: accountLabel.trim() || pid,
    };
  }
  const rawAgent = owner.agent.trim().toLowerCase();
  const archetypeId = classifyRuntimeArchetype(rawAgent);
  const catalogColor = RUNTIME_ARCHETYPE_CATALOG[archetypeId].accentColor;
  if (archetypeId === 'agy') {
    const sourceTag = rawAgent === 'agy-app' ? 'App' : rawAgent === 'agy' ? 'CLI' : accountLabel;
    return {
      runtimeKey: 'runtime:agy',
      archetypeId: 'agy',
      accentColor: catalogColor,
      ownerKind: 'runtime',
      title: 'Agy',
      sourceTag,
    };
  }
  if (archetypeId === 'codex') {
    return {
      runtimeKey: 'runtime:codex',
      archetypeId: 'codex',
      accentColor: catalogColor,
      ownerKind: 'runtime',
      title: 'Codex',
    };
  }
  if (archetypeId === 'claude') {
    return {
      runtimeKey: 'runtime:claude',
      archetypeId: 'claude',
      accentColor: catalogColor,
      ownerKind: 'runtime',
      title: 'Claude',
    };
  }
  if (archetypeId !== 'custom') {
    const niceTitle = archetypeId === 'acp' ? 'ACP' : archetypeId === 'pi' ? 'Pi' : 'ZCode';
    return {
      runtimeKey: `runtime:${archetypeId}`,
      archetypeId,
      accentColor: catalogColor,
      ownerKind: 'runtime',
      title: accountLabel.trim() || niceTitle,
    };
  }
  const customColor = PROVIDER_PALETTE[fnv1aHash(rawAgent) % PROVIDER_PALETTE.length]!;
  return {
    runtimeKey: `runtime:${rawAgent}`,
    archetypeId: 'custom',
    accentColor: customColor,
    ownerKind: 'runtime',
    title: accountLabel.trim() || owner.agent,
  };
}
