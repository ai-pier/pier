import type { QuotaOverviewItem, QuotaOwner, QuotaView, QuotaWindow } from '@ai-pier/core';
import type { HudQuotaAccount, QuotaOverviewSnapshot } from '@ai-pier/sdk';
import type { RuntimeArchetypeId } from './character-identity.ts';
import {
  classifyQuotaTone,
  classifyWindowHorizon,
  extractPoolName,
  formatQuotaPercent,
  formatQuotaResetText,
  formatShortPoolLabel,
  HORIZON_ORDER,
  horizonDisplayLabel,
  resolveOwnerIdentity,
  type NormalizedOwnerIdentity,
  type QuotaTone,
  type QuotaWindowHorizon,
} from './quota-format.ts';

export {
  classifyQuotaTone,
  classifyWindowHorizon,
  formatQuotaPercent,
  formatQuotaResetText,
  formatShortPoolLabel,
  type QuotaTone,
  type QuotaWindowHorizon,
} from './quota-format.ts';

export interface WorldQuotaWindowView {
  id: string;
  rawLabel: string;
  horizon: QuotaWindowHorizon;
  horizonLabel: string;
  poolName?: string;
  poolShortLabel?: string;
  remainingPercent?: number;
  amountLabel?: string;
  unlimited: boolean;
  exhausted: boolean;
  optional: boolean;
  resetInMs?: number;
  resetText?: string;
  tone: QuotaTone;
}

export interface WorldQuotaPoolView {
  id: string;
  label?: string;
  shortLabel?: string;
  windows: readonly WorldQuotaWindowView[];
  /** Weekly remaining % when present, otherwise lowest primary window %. */
  headlinePercent?: number;
  headlineIsWeekly: boolean;
  minPercent?: number;
  exhausted: boolean;
  cooldownLabel?: string;
  tone: QuotaTone;
}

export interface WorldQuotaSecondaryPool {
  shortLabel: string;
  percent: number;
  tone: QuotaTone;
  isWeekly: boolean;
}

export interface WorldQuotaRuntimeCard {
  key: string;
  runtimeKey: string;
  archetypeId: RuntimeArchetypeId;
  accentColor: string;
  ownerKind: 'runtime' | 'provider';
  title: string;
  mergedSources: readonly string[];
  deviceId: string;
  deviceStatus: QuotaOverviewItem['status'];
  planLabel?: string;
  availability: 'available' | 'unavailable' | 'failed';
  activeSupported: boolean;
  pools: readonly WorldQuotaPoolView[];
  primaryPercent?: number;
  primaryIsWeekly: boolean;
  secondaryPools: readonly WorldQuotaSecondaryPool[];
  exhausted: boolean;
  cooldownLabel?: string;
  tone: QuotaTone | 'muted';
}

export interface WorldQuotaRuntimeChip {
  runtimeKey: string;
  title: string;
  accentColor: string;
  percent?: number;
  isWeekly: boolean;
  secondaryHint?: WorldQuotaSecondaryPool;
  exhausted: boolean;
  cooldownLabel?: string;
  tone: QuotaTone;
  tooltip: string;
}

export interface WorldQuotaViewModel {
  cards: readonly WorldQuotaRuntimeCard[];
  runtimeTabs: readonly { key: string; label: string; accentColor: string; count: number }[];
  hudChips: readonly WorldQuotaRuntimeChip[];
  hiddenUnsupportedCount: number;
  overallTone?: 'danger' | 'cooldown' | 'warn';
}

interface CandidateViewRecord {
  account: HudQuotaAccount;
  rawView?: QuotaView;
  quotaScopeId: string;
  activeSupported: boolean;
  observedMs: number;
  ownerId: NormalizedOwnerIdentity;
}

function buildPools(
  account: HudQuotaAccount,
  rawView: QuotaView | undefined,
  isEn: boolean,
): WorldQuotaPoolView[] {
  const rawSnap =
    rawView?.current.kind === 'available' ? rawView.current.snapshot : rawView?.lastSnapshot;
  const rawWinById = new Map<string, QuotaWindow>();
  for (const rw of rawSnap?.windows ?? []) rawWinById.set(rw.id, rw);

  const poolBuckets = new Map<string, { label?: string; windows: WorldQuotaWindowView[] }>();
  for (const win of account.windows) {
    const rawWin = rawWinById.get(win.id);
    const poolName = extractPoolName(win, rawWin);
    const horizon = classifyWindowHorizon(win.id, win.label);
    const resetText = formatQuotaResetText(win, isEn);
    const view: WorldQuotaWindowView = {
      id: win.id,
      rawLabel: win.label,
      horizon,
      horizonLabel: horizonDisplayLabel(horizon, win.label, poolName, isEn),
      ...(poolName && { poolName, poolShortLabel: formatShortPoolLabel(poolName) }),
      ...(win.remainingPercent !== undefined && { remainingPercent: win.remainingPercent }),
      ...(win.amountLabel && { amountLabel: win.amountLabel }),
      unlimited: win.unlimited,
      exhausted: win.exhausted,
      optional: win.optional,
      ...(win.resetInMs !== undefined && { resetInMs: win.resetInMs }),
      ...(resetText && { resetText }),
      tone: classifyQuotaTone(win.remainingPercent, win.exhausted),
    };
    const bucketKey = poolName ?? '__default__';
    const existing = poolBuckets.get(bucketKey);
    if (existing) existing.windows.push(view);
    else poolBuckets.set(bucketKey, { ...(poolName && { label: poolName }), windows: [view] });
  }

  const pools: WorldQuotaPoolView[] = [];
  for (const [id, bucket] of poolBuckets.entries()) {
    bucket.windows.sort((a, b) => HORIZON_ORDER[a.horizon] - HORIZON_ORDER[b.horizon]);
    const primary = bucket.windows.filter((w) => !w.optional);
    const weeklyWin = primary.find(
      (w) => w.horizon === 'weekly' && w.remainingPercent !== undefined,
    );
    const percents = primary
      .map((w) => w.remainingPercent)
      .filter((v): v is number => v !== undefined);
    const minPercent = percents.length > 0 ? Math.min(...percents) : undefined;
    const headlinePercent = weeklyWin?.remainingPercent ?? minPercent;
    const exhaustedWin = primary.find((w) => w.exhausted);
    const exhausted = exhaustedWin !== undefined;
    pools.push({
      id,
      ...(bucket.label && {
        label: bucket.label,
        shortLabel: formatShortPoolLabel(bucket.label),
      }),
      windows: bucket.windows,
      ...(headlinePercent !== undefined && { headlinePercent }),
      headlineIsWeekly: weeklyWin !== undefined,
      ...(minPercent !== undefined && { minPercent }),
      exhausted,
      ...(exhaustedWin?.resetText && { cooldownLabel: exhaustedWin.resetText }),
      tone: classifyQuotaTone(headlinePercent, exhausted),
    });
  }
  return pools;
}

function recordRichnessScore(rec: CandidateViewRecord): number {
  let score = 0;
  if (rec.account.windows.length > 0) score += 1000 + rec.account.windows.length * 10;
  if (rec.account.availability === 'available') score += 400;
  else if (rec.account.availability === 'failed') score += 200;
  if (rec.account.exhausted) score += 100;
  if (rec.activeSupported) score += 50;
  return score;
}

function observedTimestampMs(view: QuotaView | undefined): number {
  if (!view) return 0;
  const iso =
    view.current.kind === 'available'
      ? view.current.snapshot.observedAt
      : (view.lastSnapshot?.observedAt ?? view.fetchedAt);
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function worldOwnerKey(owner: QuotaOwner): string {
  return owner.kind === 'runtime' ? `runtime:${owner.agent}` : `provider:${owner.providerId}`;
}

function collectCandidates(quota: QuotaOverviewSnapshot): {
  candidates: CandidateViewRecord[];
  hiddenCount: number;
} {
  const accountByKey = new Map(quota.accounts.map((acc) => [acc.key, acc]));
  const representedOwners = new Set<string>();
  for (const acc of quota.accounts) {
    const owners = acc.owners?.length ? acc.owners : [acc.owner];
    for (const owner of owners) {
      representedOwners.add(JSON.stringify([acc.deviceId, worldOwnerKey(owner)]));
    }
  }
  const candidates: CandidateViewRecord[] = [];
  const hiddenKeys = new Set<string>();

  if (quota.items.length > 0) {
    for (const item of quota.items) {
      for (const view of item.views) {
        const key = `${view.target.deviceId}|${view.target.sourceBindingId}|${view.target.quotaScopeId}`;
        const account = accountByKey.get(key);
        if (!account) {
          const ownerKey = worldOwnerKey(view.target.owner);
          if (representedOwners.has(JSON.stringify([item.deviceId, ownerKey]))) {
            continue;
          }
          const rawSnap =
            view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot;
          const hasSignal = (rawSnap?.windows.length ?? 0) > 0 || view.current.kind === 'failed';
          const activeSupported = view.capabilities?.active === 'supported' || hasSignal;
          if (!activeSupported && !hasSignal) {
            hiddenKeys.add(ownerKey);
          }
          continue;
        }
        const activeSupported =
          view.capabilities?.active === 'supported' || account.windows.length > 0;
        const hasSignal =
          account.windows.length > 0 || account.exhausted || account.availability === 'failed';
        if (!activeSupported && !hasSignal) {
          hiddenKeys.add(worldOwnerKey(view.target.owner));
          continue;
        }
        candidates.push({
          account,
          rawView: view,
          quotaScopeId: view.target.quotaScopeId,
          activeSupported,
          observedMs: observedTimestampMs(view),
          ownerId: resolveOwnerIdentity(account.owner, account.label),
        });
      }
    }
  } else {
    for (const account of quota.accounts) {
      const hasSignal =
        account.windows.length > 0 || account.exhausted || account.availability === 'failed';
      if (!hasSignal && account.availability === 'unavailable') {
        hiddenKeys.add(worldOwnerKey(account.owner));
        continue;
      }
      candidates.push({
        account,
        quotaScopeId: account.key.split('|')[2]?.trim() ?? '',
        activeSupported: true,
        observedMs: 0,
        ownerId: resolveOwnerIdentity(account.owner, account.label),
      });
    }
  }
  return {
    candidates,
    hiddenCount:
      quota.items.length > 0 ? hiddenKeys.size : hiddenKeys.size + (quota.unsupportedCount ?? 0),
  };
}

export function buildWorldQuotaViewModel(
  quota: QuotaOverviewSnapshot,
  isEn: boolean,
): WorldQuotaViewModel {
  const { candidates, hiddenCount } = collectCandidates(quota);

  // Merge views sharing `(deviceId, quotaScopeId)` or the shared Agy family (`agy` + `agy-app`).
  const mergedBuckets = new Map<string, { best: CandidateViewRecord; sources: Set<string> }>();
  for (const rec of candidates) {
    const mergeKey =
      rec.ownerId.runtimeKey === 'runtime:agy'
        ? `${rec.account.deviceId}|runtime:agy`
        : rec.quotaScopeId
          ? `${rec.account.deviceId}|${rec.ownerId.runtimeKey}|${rec.quotaScopeId}`
          : `${rec.account.deviceId}|${rec.ownerId.runtimeKey}`;
    const existing = mergedBuckets.get(mergeKey);
    const sourceTags = (rec.account.owners?.length ? rec.account.owners : [rec.account.owner])
      .map((owner) => resolveOwnerIdentity(owner, rec.account.label).sourceTag)
      .filter((tag): tag is string => Boolean(tag));
    if (!existing) {
      mergedBuckets.set(mergeKey, {
        best: rec,
        sources: new Set(sourceTags),
      });
      continue;
    }
    for (const tag of sourceTags) existing.sources.add(tag);
    const curScore = recordRichnessScore(existing.best);
    const nextScore = recordRichnessScore(rec);
    if (
      nextScore > curScore ||
      (nextScore === curScore && rec.observedMs > existing.best.observedMs)
    ) {
      existing.best = rec;
    }
  }

  const runtimesWithData = new Set<string>();
  for (const bucket of mergedBuckets.values()) {
    if (bucket.best.account.windows.length > 0 || bucket.best.account.exhausted) {
      runtimesWithData.add(bucket.best.ownerId.runtimeKey);
    }
  }
  const seenEmptyPlaceholder = new Set<string>();

  const cards: WorldQuotaRuntimeCard[] = [];
  for (const [mergeKey, bucket] of mergedBuckets.entries()) {
    const rec = bucket.best;
    const hasData = rec.account.windows.length > 0 || rec.account.exhausted;
    if (!hasData && rec.account.availability !== 'failed') {
      if (runtimesWithData.has(rec.ownerId.runtimeKey)) continue;
      if (seenEmptyPlaceholder.has(rec.ownerId.runtimeKey)) continue;
      seenEmptyPlaceholder.add(rec.ownerId.runtimeKey);
    }

    const pools = buildPools(rec.account, rec.rawView, isEn);
    const primaryPool = pools[0];
    const primaryPercent = primaryPool?.headlinePercent ?? rec.account.remainingPercent;
    const secondaryPools: WorldQuotaSecondaryPool[] = pools
      .slice(1)
      .filter(
        (p): p is WorldQuotaPoolView & { headlinePercent: number } =>
          p.headlinePercent !== undefined,
      )
      .map((p) => ({
        shortLabel: p.shortLabel ?? p.label ?? p.id,
        percent: p.headlinePercent,
        tone: p.tone,
        isWeekly: p.headlineIsWeekly,
      }));

    const exhausted = rec.account.exhausted || pools.some((p) => p.exhausted);
    const toneRank: Record<QuotaTone | 'muted', number> = {
      muted: 0,
      ok: 1,
      warn: 2,
      danger: 3,
      cooldown: 4,
    };
    const worstPoolTone = pools.reduce<QuotaTone | 'muted'>(
      (acc, p) => (toneRank[p.tone] > toneRank[acc] ? p.tone : acc),
      hasData ? 'ok' : 'muted',
    );

    cards.push({
      key: mergeKey,
      runtimeKey: rec.ownerId.runtimeKey,
      archetypeId: rec.ownerId.archetypeId,
      accentColor: rec.ownerId.accentColor,
      ownerKind: rec.ownerId.ownerKind,
      title: rec.ownerId.title,
      mergedSources: [...bucket.sources].sort(),
      deviceId: rec.account.deviceId,
      deviceStatus: rec.account.deviceStatus,
      ...(rec.account.planLabel && { planLabel: rec.account.planLabel }),
      availability: rec.account.availability,
      activeSupported: rec.activeSupported,
      pools,
      ...(primaryPercent !== undefined && { primaryPercent }),
      primaryIsWeekly: primaryPool?.headlineIsWeekly ?? false,
      secondaryPools,
      exhausted,
      ...(rec.account.cooldownLabel && { cooldownLabel: rec.account.cooldownLabel }),
      tone: exhausted ? 'cooldown' : worstPoolTone,
    });
  }

  cards.sort((a, b) => {
    const aLive = a.pools.length > 0 || a.exhausted ? 1 : 0;
    const bLive = b.pools.length > 0 || b.exhausted ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    if (a.ownerKind !== b.ownerKind) return a.ownerKind === 'runtime' ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  const tabMap = new Map<
    string,
    { key: string; label: string; accentColor: string; count: number }
  >();
  for (const card of cards) {
    const existing = tabMap.get(card.runtimeKey);
    if (existing) existing.count += 1;
    else {
      tabMap.set(card.runtimeKey, {
        key: card.runtimeKey,
        label: card.title,
        accentColor: card.accentColor,
        count: 1,
      });
    }
  }

  const hudChips: WorldQuotaRuntimeChip[] = [];
  const seenChipRuntime = new Set<string>();
  for (const card of cards) {
    if (seenChipRuntime.has(card.runtimeKey)) continue;
    if (card.primaryPercent === undefined && !card.exhausted) continue;
    seenChipRuntime.add(card.runtimeKey);
    const worstSecondary = card.secondaryPools.reduce<WorldQuotaSecondaryPool | undefined>(
      (lowest, pool) => (!lowest || pool.percent < lowest.percent ? pool : lowest),
      undefined,
    );
    const chipTone: QuotaTone = card.exhausted
      ? 'cooldown'
      : classifyQuotaTone(card.primaryPercent, false);
    const poolSummaryParts = card.pools
      .filter((p) => p.headlinePercent !== undefined)
      .map((p) => {
        const name = p.shortLabel ?? p.label ?? '';
        const horizonWord = p.headlineIsWeekly ? (isEn ? 'Weekly' : '周') : '';
        const prefix = [name, horizonWord].filter(Boolean).join(' ');
        return `${prefix ? `${prefix} ` : ''}${formatQuotaPercent(p.headlinePercent!)}`;
      });
    const sourceSuffix =
      card.mergedSources.length > 1 ? ` (${card.mergedSources.join(' + ')})` : '';
    const tooltip = `${card.title}${sourceSuffix}: ${poolSummaryParts.join(' · ') || (isEn ? 'Cooldown' : '冷却中')}`;

    hudChips.push({
      runtimeKey: card.runtimeKey,
      title: card.title,
      accentColor: card.accentColor,
      ...(card.primaryPercent !== undefined && { percent: card.primaryPercent }),
      isWeekly: card.primaryIsWeekly,
      ...(worstSecondary && { secondaryHint: worstSecondary }),
      exhausted: card.exhausted,
      ...(card.cooldownLabel && { cooldownLabel: card.cooldownLabel }),
      tone: chipTone,
      tooltip,
    });
  }

  let overallTone: 'danger' | 'cooldown' | 'warn' | undefined;
  for (const chip of hudChips) {
    const t = chip.exhausted
      ? 'cooldown'
      : chip.tone === 'danger' || chip.secondaryHint?.tone === 'danger'
        ? 'danger'
        : chip.tone === 'warn' || chip.secondaryHint?.tone === 'warn'
          ? 'warn'
          : undefined;
    if (t === 'cooldown') {
      overallTone = 'cooldown';
      break;
    }
    if (t === 'danger') overallTone = 'danger';
    else if (t === 'warn' && overallTone === undefined) overallTone = 'warn';
  }

  return {
    cards,
    runtimeTabs: tabMap.size >= 2 ? [...tabMap.values()] : [],
    hudChips,
    hiddenUnsupportedCount: hiddenCount,
    ...(overallTone && { overallTone }),
  };
}
