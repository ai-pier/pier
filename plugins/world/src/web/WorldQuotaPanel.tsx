import { useMemo, useState } from 'react';
import type { QuotaOverviewSnapshot } from '@ai-pier/sdk';
import { describeQuotaEmptyNotice, type WorldCapabilities } from '../capabilities.ts';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import {
  buildWorldQuotaViewModel,
  formatQuotaPercent,
  type WorldQuotaRuntimeCard,
  type WorldQuotaViewModel,
} from '../quota-view-model.ts';
import { formatCooldownRemaining } from './iso-math.ts';
import { getSkinCopy } from './themes.ts';

interface WorldQuotaPanelProps {
  quota: QuotaOverviewSnapshot;
  quotaModel?: WorldQuotaViewModel;
  capabilities?: WorldCapabilities;
  buildings: readonly WorldBuilding[];
  skin: WorldSkin;
  theme: 'light' | 'dark';
  isEn: boolean;
  onRefresh(): Promise<void>;
  onInspectWorker(building: WorldBuilding, worker: WorldWorker): void;
  onClose(): void;
}

function panelTitle(skin: WorldSkin, isEn: boolean): string {
  if (skin === 'cyber') return isEn ? 'Quotas & Cooldowns' : '额度与冷却监控';
  if (skin === 'raft') return isEn ? 'Filter Reserve & CD' : '滤芯额度与冷却';
  return isEn ? 'Reserve & Cooldowns' : '储备额度与冷却';
}

function QuotaRuntimeCard({
  card,
  showDeviceTag,
  isEn,
}: {
  card: WorldQuotaRuntimeCard;
  showDeviceTag: boolean;
  isEn: boolean;
}) {
  const isMultiPool = card.pools.length > 1;
  const headlineText = card.exhausted
    ? card.cooldownLabel
      ? `CD ${card.cooldownLabel}`
      : isEn
        ? 'Exhausted'
        : '已耗尽'
    : card.primaryPercent !== undefined
      ? `${card.primaryIsWeekly ? (isEn ? 'W ' : '周 ') : ''}${formatQuotaPercent(card.primaryPercent)}`
      : card.availability === 'failed'
        ? isEn
          ? 'Error'
          : '读取失败'
        : isEn
          ? 'Pending'
          : '待刷新';

  return (
    <article
      className="pw-quota-card"
      data-testid="world-quota-card"
      data-runtime={card.runtimeKey}
      data-tone={card.tone}
      data-exhausted={card.exhausted ? 'true' : 'false'}
    >
      <div className="pw-quota-card-head">
        <div className="pw-quota-card-id">
          <span className="pw-quota-rt-dot" style={{ background: card.accentColor }} />
          <strong className="pw-quota-card-title">{card.title}</strong>
          {card.mergedSources.length > 1 ? (
            <span className="pw-quota-sources-tag" data-testid="world-quota-merged-sources">
              {card.mergedSources.join(' + ')}
            </span>
          ) : null}
          {card.planLabel ? <span className="pw-quota-plan-tag">{card.planLabel}</span> : null}
          {showDeviceTag ? (
            <span className="pw-quota-device-tag">{card.deviceId.slice(0, 8)}</span>
          ) : null}
        </div>
        <span className="pw-quota-pill" data-tone={card.exhausted ? 'cooldown' : card.tone}>
          {headlineText}
        </span>
      </div>

      {card.pools.length > 0 ? (
        <div className="pw-quota-pools">
          {card.pools.map((pool) => (
            <div
              key={pool.id}
              className="pw-quota-pool"
              data-multi={isMultiPool ? 'true' : undefined}
            >
              {isMultiPool && pool.label ? (
                <div className="pw-quota-pool-title">
                  <span>{pool.label}</span>
                  {pool.headlinePercent !== undefined ? (
                    <span className="pw-quota-pool-headline" data-tone={pool.tone}>
                      {formatQuotaPercent(pool.headlinePercent)}
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div className="pw-quota-win-grid" data-cols={pool.windows.length >= 2 ? '2' : '1'}>
                {pool.windows.map((win) => (
                  <div key={win.id} className="pw-quota-win-cell" data-tone={win.tone}>
                    <div className="pw-quota-win-top">
                      <span className="pw-quota-horizon-tag" data-horizon={win.horizon}>
                        {win.horizonLabel}
                      </span>
                      <strong className="pw-quota-win-pct">
                        {win.unlimited
                          ? isEn
                            ? '∞'
                            : '无限'
                          : win.amountLabel
                            ? win.amountLabel
                            : win.remainingPercent !== undefined
                              ? formatQuotaPercent(win.remainingPercent)
                              : '--'}
                      </strong>
                    </div>
                    {!win.unlimited && win.remainingPercent !== undefined ? (
                      <div className="pw-quota-bar">
                        <div
                          className="pw-quota-bar-fill"
                          data-tone={win.tone}
                          style={{ width: `${win.remainingPercent}%` }}
                        />
                      </div>
                    ) : null}
                    {win.resetText ? (
                      <span className="pw-quota-win-reset">{win.resetText}</span>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p className="pw-quota-card-hint">
          {card.availability === 'failed'
            ? isEn
              ? 'Failed to fetch latest quota snapshot. Click Refresh to retry.'
              : '最近一次读取额度失败，点击右上角「刷新」重试。'
            : isEn
              ? 'Quota-capable runtime detected. Click Refresh to sync live windows.'
              : '已识别支持查额度的运行时，点击右上角「刷新」同步周额度与 5h 窗口。'}
        </p>
      )}
    </article>
  );
}

export function WorldQuotaPanel({
  quota,
  quotaModel,
  capabilities,
  buildings,
  skin,
  isEn,
  onRefresh,
  onInspectWorker,
  onClose,
}: WorldQuotaPanelProps) {
  const copy = getSkinCopy(skin, isEn);
  const nowMs = Date.now();
  const [selectedRuntime, setSelectedRuntime] = useState<string>('all');

  const model = useMemo(
    () => quotaModel ?? buildWorldQuotaViewModel(quota, isEn),
    [quotaModel, quota, isEn],
  );

  const effectiveRuntime =
    selectedRuntime === 'all' || model.runtimeTabs.some((t) => t.key === selectedRuntime)
      ? selectedRuntime
      : 'all';

  const visibleCards = useMemo(
    () =>
      effectiveRuntime === 'all'
        ? model.cards
        : model.cards.filter((c) => c.runtimeKey === effectiveRuntime),
    [model.cards, effectiveRuntime],
  );

  const runtimeCardCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const card of model.cards) {
      counts.set(card.runtimeKey, (counts.get(card.runtimeKey) ?? 0) + 1);
    }
    return counts;
  }, [model.cards]);

  const coolingWorkers = useMemo(() => {
    const list: Array<{ building: WorldBuilding; worker: WorldWorker }> = [];
    for (const b of buildings) {
      for (const w of b.workers) {
        if (w.state === 'cooldown') list.push({ building: b, worker: w });
      }
    }
    return list;
  }, [buildings]);

  const lowestPercent = useMemo(() => {
    let min: number | null = null;
    for (const c of model.cards) {
      if (c.primaryPercent !== undefined) {
        min = min === null ? c.primaryPercent : Math.min(min, c.primaryPercent);
      }
    }
    return min;
  }, [model.cards]);

  const effectiveEmptyReason =
    quota.emptyReason ??
    (!quota.quotaHasProvider
      ? 'no_provider'
      : quota.supportedChannelCount === 0
        ? 'no_supported_channel'
        : 'empty');

  const resolvedCapabilities =
    effectiveEmptyReason === 'no_provider'
      ? {
          ...(capabilities ?? {
            topologyStatus: 'empty' as const,
            hasTopologyGroups: false,
            hasLeadRoles: false,
            hasUnifiedReadCursors: false,
          }),
          quotaStatus: 'no_provider' as const,
        }
      : effectiveEmptyReason === 'no_supported_channel'
        ? {
            ...(capabilities ?? {
              topologyStatus: 'empty' as const,
              hasTopologyGroups: false,
              hasLeadRoles: false,
              hasUnifiedReadCursors: false,
            }),
            quotaStatus: 'no_accounts' as const,
          }
        : capabilities;

  const emptyNotice = describeQuotaEmptyNotice(resolvedCapabilities, isEn);

  return (
    <aside
      className="pw-drawer pw-quota-drawer"
      data-testid="world-quota-panel"
      aria-label={isEn ? 'Quotas & Cooldown Monitor' : '额度与冷却监控'}
    >
      <div className="pw-drawer-head">
        <div className="pw-drawer-title-group">
          <span className="pw-level-chip">⚡</span>
          <h3 className="pw-drawer-title">{panelTitle(skin, isEn)}</h3>
        </div>
        <div className="pw-sp-actions">
          <button
            type="button"
            className="pw-tool-btn"
            disabled={quota.phase === 'loading'}
            onClick={() => void onRefresh()}
          >
            {isEn ? 'Refresh' : '刷新'}
          </button>
          <button
            type="button"
            className="pw-icon-btn"
            onClick={onClose}
            aria-label={isEn ? 'Close quota panel' : '关闭额度面板'}
          >
            ×
          </button>
        </div>
      </div>

      {quota.error ? <div className="pw-sp-error">{quota.error.message}</div> : null}

      <div className="pw-drawer-body">
        {model.cards.length > 0 || coolingWorkers.length > 0 ? (
          <div className="pw-quota-summary-strip" data-testid="world-quota-summary">
            <div className="pw-quota-kpi">
              <span>{isEn ? 'Runtimes' : '已监控'}</span>
              <strong>{model.cards.length}</strong>
            </div>
            <div className="pw-quota-kpi">
              <span>{isEn ? 'Lowest' : '最低余量'}</span>
              <strong data-tone={model.overallTone}>
                {lowestPercent !== null ? formatQuotaPercent(lowestPercent) : '--'}
              </strong>
            </div>
            <div className="pw-quota-kpi">
              <span>{isEn ? 'Cooling' : '冷却中'}</span>
              <strong data-tone={coolingWorkers.length > 0 ? 'cooldown' : undefined}>
                {coolingWorkers.length}
              </strong>
            </div>
          </div>
        ) : null}

        {model.runtimeTabs.length >= 2 ? (
          <div
            className="pw-quota-tabs"
            role="tablist"
            aria-label={isEn ? 'Filter by runtime' : '按 Runtime 筛选额度'}
          >
            <button
              type="button"
              role="tab"
              className="pw-quota-tab"
              aria-selected={effectiveRuntime === 'all'}
              data-active={effectiveRuntime === 'all' ? 'true' : undefined}
              onClick={() => setSelectedRuntime('all')}
            >
              {isEn ? `All (${model.cards.length})` : `全部 (${model.cards.length})`}
            </button>
            {model.runtimeTabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                className="pw-quota-tab"
                data-testid={`world-quota-tab-${tab.key}`}
                aria-selected={effectiveRuntime === tab.key}
                data-active={effectiveRuntime === tab.key ? 'true' : undefined}
                onClick={() => setSelectedRuntime(tab.key)}
              >
                <span className="pw-quota-rt-dot" style={{ background: tab.accentColor }} />
                <span>{tab.label}</span>
              </button>
            ))}
          </div>
        ) : null}

        {visibleCards.length === 0 ? (
          quota.phase === 'loading' ? (
            <div className="pw-quota-loading">{isEn ? 'Loading quota...' : '正在加载额度...'}</div>
          ) : (
            <div
              className="pw-quota-cap-box"
              data-testid="world-quota-capability-notice"
              data-status={effectiveEmptyReason}
              data-degraded={emptyNotice.degraded ? 'true' : undefined}
            >
              <strong>{emptyNotice.title}</strong>
              <p>{emptyNotice.detail}</p>
            </div>
          )
        ) : (
          <div className="pw-quota-card-list">
            {visibleCards.map((card) => (
              <QuotaRuntimeCard
                key={card.key}
                card={card}
                showDeviceTag={(runtimeCardCounts.get(card.runtimeKey) ?? 0) > 1}
                isEn={isEn}
              />
            ))}
          </div>
        )}

        {coolingWorkers.length > 0 ? (
          <section className="pw-cooling-section" data-testid="world-quota-cooldowns">
            <h4 className="pw-inspector-sec-head">
              {copy.cooldownLabel} ({coolingWorkers.length})
            </h4>
            <ul className="pw-cooling-list">
              {coolingWorkers.map(({ building, worker }) => (
                <li key={worker.sessionId} className="pw-cooling-item">
                  <button
                    type="button"
                    className="pw-cooling-btn"
                    onClick={() => onInspectWorker(building, worker)}
                  >
                    <span className="pw-cooling-cd-badge">
                      CD {formatCooldownRemaining(worker.cooldownResetsAt, nowMs)}
                    </span>
                    <div className="pw-cooling-main">
                      <span className="pw-cooling-title">{worker.title}</span>
                      <span className="pw-cooling-meta">
                        {worker.agentLabel} · {building.title}
                      </span>
                    </div>
                    <span className="pw-cooling-arrow" aria-hidden="true">
                      →
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {model.hiddenUnsupportedCount > 0 ? (
          <p className="pw-quota-hidden-note" data-testid="world-quota-hidden-note">
            {isEn
              ? `${model.hiddenUnsupportedCount} channels without quota reporting hidden`
              : `已自动隐藏 ${model.hiddenUnsupportedCount} 个不支持查额度的通道`}
          </p>
        ) : null}
      </div>
    </aside>
  );
}
