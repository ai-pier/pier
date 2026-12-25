import { PierQuotaPanel } from '@ai-pier/react';
import type { QuotaOverviewSnapshot } from '@ai-pier/sdk';
import { describeQuotaEmptyNotice, type WorldCapabilities } from '../capabilities.ts';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { formatCooldownRemaining } from './iso-math.ts';
import { getSkinCopy } from './themes.ts';

interface WorldQuotaPanelProps {
  quota: QuotaOverviewSnapshot;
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

export function WorldQuotaPanel({
  quota,
  capabilities,
  buildings,
  skin,
  theme,
  isEn,
  onRefresh,
  onInspectWorker,
  onClose,
}: WorldQuotaPanelProps) {
  const copy = getSkinCopy(skin, isEn);
  const nowMs = Date.now();

  const coolingWorkers: Array<{ building: WorldBuilding; worker: WorldWorker }> = [];
  for (const b of buildings) {
    for (const w of b.workers) {
      if (w.state === 'cooldown') coolingWorkers.push({ building: b, worker: w });
    }
  }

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
        <PierQuotaPanel
          snapshot={quota}
          theme={theme}
          locale={isEn ? 'en' : 'zh'}
          className="pw-official-qpanel"
          onRefresh={onRefresh}
          renderEmpty={(reason) => {
            const resolvedCapabilities =
              reason === 'no_provider'
                ? {
                    ...(capabilities ?? {
                      topologyStatus: 'empty' as const,
                      hasTopologyGroups: false,
                      hasLeadRoles: false,
                      hasUnifiedReadCursors: false,
                    }),
                    quotaStatus: 'no_provider' as const,
                  }
                : reason === 'no_supported_channel'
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
            const notice = describeQuotaEmptyNotice(resolvedCapabilities, isEn);
            return (
              <div
                className="pw-quota-cap-box"
                data-testid="world-quota-capability-notice"
                data-status={reason}
                data-degraded={notice.degraded ? 'true' : undefined}
              >
                <strong>{notice.title}</strong>
                <p>{notice.detail}</p>
              </div>
            );
          }}
        />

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
