import { useCallback, useEffect, useState } from 'react';
import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { formatCooldownRemaining } from './iso-math.ts';
import { getSkinCopy } from './themes.ts';

export interface QuotaWindowItem {
  id: string;
  label: string;
  remainingPercent?: number;
  usedPercent?: number;
  windowSeconds?: number;
  resetsAt?: string;
}

export interface QuotaChannelCard {
  key: string;
  deviceId: string;
  deviceName: string;
  label: string;
  ownerLabel: string;
  freshness: string;
  observedAt?: string;
  minRemainingPercent: number;
  windows: QuotaWindowItem[];
}

interface RawQuotaResponse {
  devices?: Array<{
    deviceId: string;
    deviceName: string;
    online: boolean;
    views?: Array<{
      target?: {
        quotaScopeId?: string;
        owner?: { kind?: string; agent?: string; providerId?: string };
      };
      freshness?: string;
      current?: {
        kind?: string;
        snapshot?: {
          label?: string;
          observedAt?: string;
          windows?: Array<{
            id: string;
            label?: string;
            windowSeconds?: number;
            resetsAt?: string;
            metric?: { kind?: string; remainingPercent?: number; usedPercent?: number };
          }>;
        };
      };
    }>;
  }>;
}

export function parseAvailableQuotaCards(raw: RawQuotaResponse | null): QuotaChannelCard[] {
  if (!raw?.devices) return [];
  const cards: QuotaChannelCard[] = [];
  const seenScope = new Set<string>();

  for (const dev of raw.devices) {
    for (const view of dev.views ?? []) {
      if (view.current?.kind !== 'available' || !view.current.snapshot) continue;
      const snap = view.current.snapshot;
      const windows: QuotaWindowItem[] = (snap.windows ?? [])
        .map((w) => {
          const rem =
            w.metric?.kind === 'percent' && typeof w.metric.remainingPercent === 'number'
              ? Math.max(0, Math.min(100, w.metric.remainingPercent))
              : undefined;
          const used =
            w.metric?.kind === 'percent' && typeof w.metric.usedPercent === 'number'
              ? Math.max(0, Math.min(100, w.metric.usedPercent))
              : undefined;
          return {
            id: w.id,
            label: (w.label || w.id).replace(/\s*Remaining$/i, ''),
            ...(rem !== undefined && { remainingPercent: rem }),
            ...(used !== undefined && { usedPercent: used }),
            ...(w.windowSeconds !== undefined && { windowSeconds: w.windowSeconds }),
            ...(w.resetsAt && { resetsAt: w.resetsAt }),
          };
        })
        .filter((w) => w.remainingPercent !== undefined);

      if (windows.length === 0) continue;

      const owner = view.target?.owner;
      const ownerLabel =
        owner?.kind === 'provider'
          ? owner.providerId || snap.label || 'Provider'
          : owner?.agent || snap.label || 'Runtime';
      const dedupeKey = `${dev.deviceId}:${view.target?.quotaScopeId ?? ownerLabel}:${snap.label ?? ''}`;
      if (seenScope.has(dedupeKey)) continue;
      seenScope.add(dedupeKey);

      const minRemaining = Math.min(...windows.map((w) => w.remainingPercent ?? 100));
      cards.push({
        key: dedupeKey,
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        label: snap.label || ownerLabel,
        ownerLabel,
        freshness: view.freshness ?? 'fresh',
        ...(snap.observedAt && { observedAt: snap.observedAt }),
        minRemainingPercent: minRemaining,
        windows,
      });
    }
  }

  cards.sort((a, b) => a.minRemainingPercent - b.minRemainingPercent);
  return cards;
}

export async function fetchOptionalQuotaCards(
  client: PierSidePaneClient,
): Promise<QuotaChannelCard[]> {
  try {
    const raw = await client.request<RawQuotaResponse>('/api/plugins/usage/quota');
    return parseAvailableQuotaCards(raw);
  } catch {
    return [];
  }
}

function formatWindowSpan(seconds?: number): string {
  if (!seconds || seconds <= 0) return '';
  if (seconds >= 86400 * 6) return `${Math.round(seconds / 86400)}d`;
  if (seconds >= 3600) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 60)}m`;
}

function toneForRemaining(pct: number): 'good' | 'warn' | 'danger' {
  if (pct <= 15) return 'danger';
  if (pct <= 40) return 'warn';
  return 'good';
}

interface WorldQuotaPanelProps {
  client: PierSidePaneClient;
  cards: readonly QuotaChannelCard[];
  buildings: readonly WorldBuilding[];
  skin: WorldSkin;
  isEn: boolean;
  onCardsUpdated(next: QuotaChannelCard[]): void;
  onInspectWorker(building: WorldBuilding, worker: WorldWorker): void;
  onClose(): void;
}

export function WorldQuotaPanel({
  client,
  cards,
  buildings,
  skin,
  isEn,
  onCardsUpdated,
  onInspectWorker,
  onClose,
}: WorldQuotaPanelProps) {
  const copy = getSkinCopy(skin, isEn);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nowMs = Date.now();

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      await client
        .request('/api/plugins/usage/quota/refresh', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
        .catch(() => undefined);
      const next = await fetchOptionalQuotaCards(client);
      onCardsUpdated(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }, [client, onCardsUpdated]);

  useEffect(() => {
    if (cards.length === 0) {
      void fetchOptionalQuotaCards(client).then(onCardsUpdated);
    }
  }, [cards.length, client, onCardsUpdated]);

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
          <h3 className="pw-drawer-title">
            {skin === 'cyber'
              ? isEn
                ? 'Energy Reactors & Quotas'
                : '反应堆能源 · 实时额度'
              : isEn
                ? 'Bean Reserve & Quotas'
                : '咖啡豆储备 · 实时额度'}
          </h3>
        </div>
        <div className="pw-sp-actions">
          <button
            type="button"
            className="pw-icon-btn"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            title={isEn ? 'Refresh live quotas' : '主动刷新上游额度'}
            aria-label={isEn ? 'Refresh quotas' : '刷新额度'}
          >
            {refreshing ? '…' : '↻'}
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

      {error ? <div className="pw-sp-error">{error}</div> : null}

      <div className="pw-drawer-body">
        {cards.length === 0 ? (
          <div className="pw-empty-note">
            {isEn
              ? 'No queryable account quota windows detected on connected devices yet.'
              : '当前设备暂未检测到可查询剩余额度的账号窗口（仅展示支持实时查询额度的通道）。'}
          </div>
        ) : (
          <div className="pw-quota-list">
            {cards.map((card) => (
              <div key={card.key} className="pw-quota-card">
                <div className="pw-quota-card-head">
                  <div>
                    <strong className="pw-quota-name">{card.label}</strong>
                    <span className="pw-quota-dev">{card.deviceName}</span>
                  </div>
                  <span
                    className="pw-quota-pct"
                    data-tone={toneForRemaining(card.minRemainingPercent)}
                  >
                    {Math.round(card.minRemainingPercent)}%
                  </span>
                </div>

                <div className="pw-quota-windows">
                  {card.windows.map((win) => {
                    const pct = win.remainingPercent ?? 0;
                    const tone = toneForRemaining(pct);
                    const span = formatWindowSpan(win.windowSeconds);
                    const resetLabel = win.resetsAt
                      ? formatCooldownRemaining(win.resetsAt, nowMs)
                      : null;
                    return (
                      <div key={win.id} className="pw-qwin">
                        <div className="pw-qwin-top">
                          <span className="pw-qwin-label">
                            {win.label}
                            {span ? ` (${span})` : ''}
                          </span>
                          <span className="pw-qwin-val" data-tone={tone}>
                            {pct.toFixed(pct < 10 ? 1 : 0)}%
                            {resetLabel && resetLabel !== 'READY' ? ` · ${resetLabel}` : ''}
                          </span>
                        </div>
                        <div className="pw-qwin-bar">
                          <div
                            className="pw-qwin-fill"
                            data-tone={tone}
                            style={{ width: `${Math.max(2, Math.min(100, pct))}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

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
