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
  if (skin === 'cyber') {
    return isEn ? 'Energy Reactors & Quotas' : '反应堆能源 · 实时额度';
  }
  if (skin === 'raft') {
    return isEn ? 'Filter Reserve & Quotas' : '滤芯能源 · 实时额度';
  }
  return isEn ? 'Bean Reserve & Quotas' : '咖啡豆储备 · 实时额度';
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

        <div className="pw-quota-head-pills">
          {card.exhausted ? (
            <span className="pw-quota-pill" data-tone="cooldown">
              {card.cooldownLabel
                ? isEn
                  ? `CD ${card.cooldownLabel}`
                  : `冷却 ${card.cooldownLabel}`
                : isEn
                  ? 'Exhausted'
                  : '已耗尽'}
            </span>
          ) : isMultiPool ? (
            card.pools
              .filter((p) => p.headlinePercent !== undefined)
              .map((pool) => (
                <span key={pool.id} className="pw-quota-pill" data-tone={pool.tone}>
                  {pool.shortLabel ? `${pool.shortLabel} ` : ''}
                  {formatQuotaPercent(pool.headlinePercent!)}
                </span>
              ))
          ) : card.primaryPercent !== undefined ? (
            <span className="pw-quota-pill" data-tone={card.tone}>
              {card.primaryIsWeekly ? (isEn ? 'W ' : '周 ') : ''}
              {formatQuotaPercent(card.primaryPercent)}
            </span>
          ) : (
            <span className="pw-quota-pill" data-tone="muted">
              {card.availability === 'failed'
                ? isEn
                  ? 'Error'
                  : '读取失败'
                : isEn
                  ? 'Pending'
                  : '待刷新'}
            </span>
          )}
        </div>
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
                      {pool.headlineIsWeekly ? (isEn ? 'Weekly ' : '周额度 ') : ''}
                      {formatQuotaPercent(pool.headlinePercent)}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {pool.windows.map((win) => (
                <div key={win.id} className="pw-quota-win-row">
                  <div className="pw-quota-win-meta">
                    <span className="pw-quota-horizon-tag" data-horizon={win.horizon}>
                      {win.horizonLabel}
                    </span>
                    <span className="pw-quota-win-value">
                      <strong>
                        {win.unlimited
                          ? isEn
                            ? 'Unlimited'
                            : '无限'
                          : win.amountLabel
                            ? win.amountLabel
                            : win.remainingPercent !== undefined
                              ? formatQuotaPercent(win.remainingPercent)
                              : '--'}
                      </strong>
                      {win.resetText ? (
                        <span className="pw-quota-win-reset"> · {win.resetText}</span>
                      ) : null}
                    </span>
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
                </div>
              ))}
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
              ? 'Quota-capable runtime detected. Click Refresh or complete a turn to sync live windows.'
              : '已识别支持查额度的运行时，点击右上角「刷新」或完成一轮对话后自动同步周额度与 5h 窗口。'}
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

  const coolingWorkers: Array<{ building: WorldBuilding; worker: WorldWorker }> = [];
  for (const b of buildings) {
    for (const w of b.workers) {
      if (w.state === 'cooldown') coolingWorkers.push({ building: b, worker: w });
    }
  }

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
      aria-label={isEn ? 'Energy & Quota Monitor' : '能源舱与实时额度'}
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

        {model.hiddenUnsupportedCount > 0 ? (
          <p className="pw-quota-hidden-note" data-testid="world-quota-hidden-note">
            {isEn
              ? `${model.hiddenUnsupportedCount} channels without quota reporting hidden`
              : `已自动隐藏 ${model.hiddenUnsupportedCount} 个不支持查额度的通道`}
          </p>
        ) : null}

        {coolingWorkers.length > 0 ? (
          <div className="pw-cooling-section">
            <h4 className="pw-section-sub">
              {copy.cooldownLabel} ({coolingWorkers.length})
            </h4>
            <ul className="pw-worker-list">
              {coolingWorkers.map(({ building, worker }) => (
                <li key={worker.sessionId} className="pw-worker-card" data-state="cooldown">
                  <div className="pw-worker-row">
                    <div className="pw-worker-main">
                      <div className="pw-worker-name">{worker.title}</div>
                      <div className="pw-worker-meta">
                        <span>{worker.agentLabel}</span>
                        <span>·</span>
                        <span>{building.title}</span>
                        <span>·</span>
                        <span>{formatCooldownRemaining(worker.cooldownResetsAt, nowMs)}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="pw-jump-btn"
                      onClick={() => onInspectWorker(building, worker)}
                    >
                      {isEn ? 'Inspect' : '查看'}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </aside>
  );
}
