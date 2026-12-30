import { useEffect, useMemo, useRef, useState } from 'react';
import type { QuotaView } from '@ai-pier/core';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { resolveQuotaClient } from './quota-client.ts';
import type { QuotaOverviewResponse } from '../quota-model.ts';
import { quotaTargetKey } from '../quota-model.ts';
import {
  formatRelativeSyncTime,
  type UsageClientLike,
  type UsageLocale,
  type UsageTheme,
} from './format.ts';
import { quotaAutoEstablishable } from './quota-format.ts';
import {
  groupSharedQuotaViews,
  projectRefreshedQuotaView,
  sharedGroupBadgeLabel,
  sharedGroupTitle,
  type QuotaCardGroup,
} from './quota-display.ts';
import { resolveDefaultQuotaDevice, resolveQuotaPresentation } from './quota-presentation.ts';
import { useQuotaClock, useQuotaSnapshot } from './useQuotaSnapshot.ts';
import { PierQuotaCard } from './PierQuotaCard.tsx';
import { QuotaAttentionStrip, type AttentionGroupItem } from './QuotaAttentionStrip.tsx';
import { QuotaDeviceSwitcher } from './QuotaDeviceSwitcher.tsx';
import { QuotaOtherChannels } from './QuotaOtherChannels.tsx';

export interface PierQuotaOverviewProps {
  client?: UsageClientLike;
  hubOrigin?: string;
  token?: string;
  fetch?: typeof fetch;
  locale?: UsageLocale;
  theme?: UsageTheme;
  /** Trusted local device ID from dashboard facts; never inferred from strings. */
  localDeviceId?: string;
}

const DEFAULT_VISIBLE_RUNTIMES = 2;

function ownerLabel(view: QuotaView): string {
  return view.target.owner.kind === 'runtime'
    ? view.target.owner.agent
    : view.target.owner.providerId;
}

function pickRefreshTarget(group: QuotaCardGroup, refreshable: ReadonlySet<string>): QuotaView {
  if (refreshable.has(quotaTargetKey(group.primary.target))) return group.primary;
  return (
    group.members.find((member) => refreshable.has(quotaTargetKey(member.target))) ?? group.primary
  );
}

export function PierQuotaOverview({
  client,
  hubOrigin,
  token,
  fetch: transport,
  locale = 'zh',
  theme,
  localDeviceId,
}: PierQuotaOverviewProps) {
  const api = useMemo(
    () => resolveQuotaClient({ client, hubOrigin, token, fetch: transport }),
    [client, hubOrigin, token, transport],
  );
  const { data, error, loading, replace } = useQuotaSnapshot<QuotaOverviewResponse>(
    (signal) => api.list({ signal }),
    `overview:${hubOrigin ?? ''}:${token ?? ''}`,
    api,
  );
  const refreshControllers = useRef(new Set<AbortController>());
  useEffect(
    () => () => {
      for (const controller of refreshControllers.current) controller.abort();
      refreshControllers.current.clear();
    },
    [api],
  );

  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [deviceNotice, setDeviceNotice] = useState<string>();
  const [owner, setOwner] = useState('');
  const [showAllRuntimes, setShowAllRuntimes] = useState(false);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [refreshError, setRefreshError] = useState<string>();

  const autoTried = useRef(new Set<string>());
  const autoQueue = useRef<QuotaView[]>([]);
  const autoActive = useRef(0);
  const autoStopped = useRef(false);
  useEffect(() => {
    autoStopped.current = false;
    return () => {
      autoStopped.current = true;
    };
  }, []);

  const now = useQuotaClock(Boolean(data));
  const en = locale === 'en';
  const devices = data?.devices ?? [];

  // Keep user's selected deviceId stable across refreshes and re-ordering;
  // only fall back deterministically if the selected device disappears.
  useEffect(() => {
    if (devices.length === 0) return;
    if (!selectedDeviceId) {
      setSelectedDeviceId(resolveDefaultQuotaDevice(devices, localDeviceId));
      return;
    }
    if (!devices.some((d) => d.deviceId === selectedDeviceId)) {
      const fallback = resolveDefaultQuotaDevice(devices, localDeviceId);
      setSelectedDeviceId(fallback);
      setDeviceNotice(
        en
          ? 'Previously selected device is no longer available; switched automatically.'
          : '原选中的设备已不可用，已自动切换。',
      );
    }
  }, [devices, selectedDeviceId, localDeviceId, en]);

  const activeDevice = useMemo(() => {
    if (devices.length === 0) return undefined;
    const matched = devices.find((d) => d.deviceId === selectedDeviceId);
    if (matched) return matched;
    const fallbackId = resolveDefaultQuotaDevice(devices, localDeviceId);
    return devices.find((d) => d.deviceId === fallbackId) ?? devices[0];
  }, [devices, selectedDeviceId, localDeviceId]);

  const owners = useMemo(
    () => [...new Set((activeDevice?.views ?? []).map((view) => ownerLabel(view)))],
    [activeDevice],
  );

  async function refresh(view: QuotaView) {
    if (!data) return;
    const key = quotaTargetKey(view.target);
    if (pending.has(key)) return;
    setPending((old) => new Set([...old, key]));
    setRefreshError(undefined);
    const controller = new AbortController();
    refreshControllers.current.add(controller);
    try {
      const updated = await api.refresh(
        {
          version: 1,
          deviceId: view.target.deviceId,
          sourceBindingId: view.target.sourceBindingId,
          owner: view.target.owner,
        },
        controller.signal,
      );
      replace((previous) => ({
        ...(previous ?? data),
        devices: (previous ?? data).devices.map((entry) => ({
          ...entry,
          views: entry.views.map((old) => projectRefreshedQuotaView(old, updated, key)),
        })),
      }));
    } catch (failure: unknown) {
      if (!controller.signal.aborted) {
        setRefreshError(
          failure instanceof Error ? failure.message : en ? 'Refresh failed' : '额度刷新失败',
        );
      }
    } finally {
      refreshControllers.current.delete(controller);
      setPending((old) => {
        const next = new Set(old);
        next.delete(key);
        return next;
      });
    }
  }

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!data) return;
    const nowMs = Date.now();
    let added = false;
    for (const entry of data.devices) {
      const refreshable = new Set(entry.refreshableTargets ?? []);
      for (const group of groupSharedQuotaViews(entry.views)) {
        const memberKeys = group.members.map((member) => quotaTargetKey(member.target));
        if (memberKeys.some((key) => autoTried.current.has(key))) continue;
        const target = pickRefreshTarget(group, refreshable);
        const targetKey = quotaTargetKey(target.target);
        if (quotaAutoEstablishable(group.primary, refreshable.has(targetKey), nowMs)) {
          for (const key of memberKeys) autoTried.current.add(key);
          autoQueue.current.push(target);
          added = true;
        }
      }
    }
    if (!added) return;
    const pump = async () => {
      try {
        while (!autoStopped.current) {
          const view = autoQueue.current.shift();
          if (!view) break;
          await refreshRef.current(view);
        }
      } catch (failure: unknown) {
        if (!autoStopped.current) {
          setRefreshError(
            failure instanceof Error ? failure.message : en ? 'Refresh failed' : '额度刷新失败',
          );
        }
      } finally {
        autoActive.current -= 1;
      }
    };
    while (autoActive.current < 2 && autoQueue.current.length > 0) {
      autoActive.current += 1;
      void pump();
    }
    // Re-run only for a new overview snapshot; clock ticks must not probe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const activeRefreshable = useMemo(
    () => new Set(activeDevice?.refreshableTargets ?? []),
    [activeDevice],
  );

  const partitioned = useMemo(() => {
    if (!activeDevice) {
      return {
        currentGroups: [] as QuotaCardGroup[],
        attentionItems: [] as AttentionGroupItem[],
        quietViews: [] as QuotaView[],
      };
    }
    const grouped = groupSharedQuotaViews(activeDevice.views).filter(
      (group) => !owner || group.members.some((member) => ownerLabel(member) === owner),
    );
    const currentGroups: QuotaCardGroup[] = [];
    const attentionItems: AttentionGroupItem[] = [];
    const quietViews: QuotaView[] = [];

    for (const group of grouped) {
      const presentation = resolveQuotaPresentation(group.primary, now, locale);
      if (presentation.kind === 'current') {
        currentGroups.push(group);
      } else if (presentation.kind === 'attention') {
        const refreshTarget = pickRefreshTarget(group, activeRefreshable);
        const isPending = group.members.some((member) =>
          pending.has(quotaTargetKey(member.target)),
        );
        attentionItems.push({
          group,
          presentation,
          refreshTarget,
          canRefresh: activeRefreshable.has(quotaTargetKey(refreshTarget.target)),
          pending: isPending,
        });
      } else {
        quietViews.push(group.primary);
      }
    }
    return { currentGroups, attentionItems, quietViews };
  }, [activeDevice, activeRefreshable, owner, now, locale, pending]);

  const visibleCurrentGroups = showAllRuntimes
    ? partitioned.currentGroups
    : partitioned.currentGroups.slice(0, DEFAULT_VISIBLE_RUNTIMES);
  const extraRuntimeCount = Math.max(
    0,
    partitioned.currentGroups.length - visibleCurrentGroups.length,
  );
  const isDeviceOffline =
    activeDevice !== undefined &&
    (activeDevice.online === false || activeDevice.status === 'offline');

  return (
    <section
      className="pier-quota-root pier-quota-overview pier-q-overview pier-qm-overview"
      data-pier-theme={theme}
      aria-label={en ? 'Model quota' : '模型额度'}
      data-testid="pier-quota-overview"
    >
      <header className="pier-qm-topbar">
        <div className="pier-qm-topbar-left">
          <h2 className="pier-qm-title">{en ? 'Quota' : '额度'}</h2>
          {devices.length > 0 && activeDevice && (
            <QuotaDeviceSwitcher
              devices={devices}
              selectedDeviceId={activeDevice.deviceId}
              locale={locale}
              theme={theme}
              onSelect={(nextId) => {
                setSelectedDeviceId(nextId);
                setOwner('');
                setShowAllRuntimes(false);
                setDeviceNotice(undefined);
              }}
            />
          )}
        </div>

        <div className="pier-qm-topbar-right">
          {owners.length > 1 && (
            <PierSelect
              variant="compact"
              locale={en ? 'en' : 'zh'}
              theme={theme === 'dark' || theme === 'light' ? theme : undefined}
              ariaLabel={en ? 'Filter quota by channel' : '按通道筛选额度'}
              title={en ? 'Filter quota by channel' : '按通道筛选额度'}
              value={owner}
              onChange={setOwner}
              options={[
                { value: '', label: en ? 'All channels' : '全部通道' },
                ...owners.map((value) => ({ value, label: value })),
              ]}
            />
          )}
          <span className="pier-qm-scope-note">
            {en ? 'Per device · not summed' : '单设备 · 跨设备不相加'}
          </span>
        </div>
      </header>

      {loading && (
        <p className="pier-qm-status-line" role="status">
          {en ? 'Reading cached quota…' : '读取额度缓存…'}
        </p>
      )}
      {deviceNotice && (
        <p className="pier-qm-status-line is-warn" role="status">
          {deviceNotice}
        </p>
      )}
      {(error || refreshError) && (
        <p className="pier-qm-status-line is-err" role="alert">
          {error ?? refreshError}
        </p>
      )}

      {activeDevice && (
        <section
          className="pier-qm-device-panel"
          data-testid="quota-device-panel"
          data-device-id={activeDevice.deviceId}
        >
          {visibleCurrentGroups.length > 0 && (
            <div
              className={`pier-qm-matrix${visibleCurrentGroups.length === 1 ? ' is-single' : ''}`}
              data-testid="quota-runtime-matrix"
            >
              {visibleCurrentGroups.map((group) => {
                const refreshTarget = pickRefreshTarget(group, activeRefreshable);
                const isPending = group.members.some((member) =>
                  pending.has(quotaTargetKey(member.target)),
                );
                return (
                  <PierQuotaCard
                    key={group.key}
                    view={group.primary}
                    refreshTarget={refreshTarget}
                    sharedMembers={group.members}
                    titleOverride={sharedGroupTitle(group)}
                    sharedBadge={sharedGroupBadgeLabel(group, locale)}
                    locale={locale}
                    now={now}
                    pending={isPending}
                    canRefresh={activeRefreshable.has(quotaTargetKey(refreshTarget.target))}
                    onRefresh={() => {
                      void refresh(refreshTarget);
                    }}
                  />
                );
              })}
            </div>
          )}

          {(extraRuntimeCount > 0 ||
            (showAllRuntimes && partitioned.currentGroups.length > DEFAULT_VISIBLE_RUNTIMES)) && (
            <div className="pier-qm-more-bar">
              <button
                type="button"
                className="pier-qm-more-btn"
                data-testid="quota-more-runtimes"
                aria-expanded={showAllRuntimes}
                onClick={() => setShowAllRuntimes((v) => !v)}
              >
                {showAllRuntimes
                  ? en
                    ? 'Show fewer runtimes'
                    : '收起其余运行时'
                  : en
                    ? `Show ${extraRuntimeCount} more runtimes`
                    : `展开其余 ${extraRuntimeCount} 个运行时`}
              </button>
            </div>
          )}

          {(partitioned.attentionItems.length > 0 || partitioned.quietViews.length > 0) && (
            <div className="pier-qm-secondary-bar">
              <QuotaAttentionStrip
                items={partitioned.attentionItems}
                locale={locale}
                now={now}
                onRefresh={(view) => {
                  void refresh(view);
                }}
              />
              <QuotaOtherChannels
                views={partitioned.quietViews}
                now={now}
                pending={pending}
                refreshable={activeRefreshable}
                locale={locale}
                onRefresh={(view) => {
                  void refresh(view);
                }}
              />
            </div>
          )}

          {partitioned.currentGroups.length === 0 &&
            partitioned.attentionItems.length === 0 &&
            partitioned.quietViews.length === 0 && (
              <p className="pier-qm-empty-line" data-offline={isDeviceOffline ? 'true' : undefined}>
                {activeDevice.status === 'hidden'
                  ? en
                    ? 'Account quota hidden on this device.'
                    : '该设备已隐藏账户额度。'
                  : activeDevice.status === 'unsupported'
                    ? en
                      ? 'This node does not support quota queries yet.'
                      : '该节点尚不支持额度查询。'
                    : isDeviceOffline
                      ? en
                        ? `Device offline${activeDevice.lastSeen ? ` · last seen ${formatRelativeSyncTime(activeDevice.lastSeen, locale)}` : ''}`
                        : `设备离线${activeDevice.lastSeen ? ` · 最后在线 ${formatRelativeSyncTime(activeDevice.lastSeen, locale)}` : ''}`
                      : en
                        ? 'No account quota observed on this device.'
                        : '该设备尚无账户额度观测。'}
              </p>
            )}
        </section>
      )}

      {data && devices.length === 0 && (
        <p className="pier-qm-empty-line">
          {en ? 'No authorized quota devices.' : '暂无已授权的额度设备。'}
        </p>
      )}
    </section>
  );
}
