import { useEffect, useMemo, useRef, useState } from 'react';
import type { QuotaView } from '@ai-pier/core';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { resolveQuotaClient } from './quota-client.ts';
import type { QuotaOverviewResponse } from '../quota-model.ts';
import { quotaTargetKey } from '../quota-model.ts';
import { type UsageClientLike, type UsageLocale, type UsageTheme } from './format.ts';
import { quotaAutoEstablishable } from './quota-format.ts';
import {
  groupSharedQuotaViews,
  projectRefreshedQuotaView,
  quotaCardTier,
  sharedGroupBadgeLabel,
  sharedGroupTitle,
} from './quota-display.ts';
import { useQuotaClock, useQuotaSnapshot } from './useQuotaSnapshot.ts';
import { PierQuotaCard } from './PierQuotaCard.tsx';
import { QuotaOtherChannels } from './QuotaOtherChannels.tsx';
import { formatRelativeSyncTime } from './format.ts';

export interface PierQuotaOverviewProps {
  client?: UsageClientLike;
  hubOrigin?: string;
  token?: string;
  fetch?: typeof fetch;
  locale?: UsageLocale;
  theme?: UsageTheme;
}
export function PierQuotaOverview({
  client,
  hubOrigin,
  token,
  fetch: transport,
  locale = 'zh',
  theme,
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
  const [device, setDevice] = useState('');
  const [owner, setOwner] = useState('');
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [refreshError, setRefreshError] = useState<string>();
  // Cold runtimes only have a synthetic unverified scope and need one active
  // read to prove the account. When the server already authorized that
  // establishment, perform it once per mount, bounded to two concurrent probes
  // and never for cooling/established targets. The queue is mount-scoped so
  // the data replacement from each probe cannot strand later candidates.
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
  const owners = [
    ...new Set(data?.devices.flatMap((entry) => entry.views.map((view) => ownerLabel(view))) ?? []),
  ];
  function ownerLabel(view: QuotaView) {
    return view.target.owner.kind === 'runtime'
      ? view.target.owner.agent
      : view.target.owner.providerId;
  }
  function deviceStatusLabel(status: string | undefined): string {
    switch (status) {
      case 'offline':
        return en ? 'Offline' : '离线';
      case 'hidden':
        return en ? 'Hidden' : '已隐藏';
      case 'unsupported':
        return en ? 'Unsupported' : '不支持额度';
      case 'failed':
        return en ? 'Sync failed' : '同步异常';
      default:
        return '';
    }
  }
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
      if (!controller.signal.aborted)
        setRefreshError(
          failure instanceof Error ? failure.message : en ? 'Refresh failed' : '额度刷新失败',
        );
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
        const refreshTarget = refreshable.has(quotaTargetKey(group.primary.target))
          ? group.primary
          : (group.members.find((member) => refreshable.has(quotaTargetKey(member.target))) ??
            group.primary);
        const targetKey = quotaTargetKey(refreshTarget.target);
        if (quotaAutoEstablishable(group.primary, refreshable.has(targetKey), nowMs)) {
          for (const key of memberKeys) autoTried.current.add(key);
          autoQueue.current.push(refreshTarget);
          added = true;
        }
      }
    }
    if (!added) return;
    const pump = async () => {
      while (!autoStopped.current) {
        const view = autoQueue.current.shift();
        if (!view) break;
        try {
          await refreshRef.current(view);
        } catch {
          // refresh() surfaces a visible error; keep draining the queue.
        }
      }
      autoActive.current -= 1;
    };
    while (autoActive.current < 2 && autoQueue.current.length > 0) {
      autoActive.current += 1;
      void pump();
    }
    // Re-run only for a new overview snapshot; clock ticks must not probe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  return (
    <section
      className="pier-quota-root pier-quota-overview pier-q-overview"
      data-pier-theme={theme}
      aria-label={en ? 'Model quota' : '模型额度'}
      data-testid="pier-quota-overview"
    >
      <header className="pier-quota-overview-header pier-q-header">
        <div className="pier-q-heading">
          <h2>{en ? 'Quota' : '额度'}</h2>
          <p className="pier-q-sub">
            {en
              ? 'Current windows per channel · never summed across devices'
              : '各通道当前额度窗口 · 跨设备不相加'}
          </p>
        </div>
        <div className="pier-q-filters">
          <label>
            {en ? 'Device' : '设备'}
            <PierSelect
              variant="compact"
              locale={en ? 'en' : 'zh'}
              theme={theme === 'dark' || theme === 'light' ? theme : undefined}
              ariaLabel={en ? 'Device' : '设备'}
              title={en ? 'Filter by device' : '按设备筛选'}
              value={device}
              onChange={setDevice}
              options={[
                { value: '', label: en ? 'All devices' : '全部设备' },
                ...(data?.devices ?? []).map((entry) => ({
                  value: entry.deviceId,
                  label: entry.deviceName,
                })),
              ]}
            />
          </label>
          <label>
            {en ? 'Channel' : '通道'}
            <PierSelect
              variant="compact"
              locale={en ? 'en' : 'zh'}
              theme={theme === 'dark' || theme === 'light' ? theme : undefined}
              ariaLabel={en ? 'Channel' : '通道'}
              title={en ? 'Filter by channel' : '按通道筛选'}
              value={owner}
              onChange={setOwner}
              options={[
                { value: '', label: en ? 'All channels' : '全部通道' },
                ...owners.map((value) => ({
                  value,
                  label: value,
                })),
              ]}
            />
          </label>
        </div>
      </header>
      {loading && <p role="status">{en ? 'Reading cached quota…' : '读取额度缓存…'}</p>}
      {(error || refreshError) && <p role="alert">{error ?? refreshError}</p>}
      {data?.devices
        .filter((entry) => !device || device === entry.deviceId)
        .map((entry) => {
          const refreshable = new Set(entry.refreshableTargets ?? []);
          const grouped = groupSharedQuotaViews(entry.views).filter(
            (group) => !owner || group.members.some((member) => ownerLabel(member) === owner),
          );
          const cardGroups = grouped.filter((group) => {
            const tier = quotaCardTier(group.primary);
            return tier === 'quota' || tier === 'attention';
          });
          const quietViews = grouped
            .filter((group) => quotaCardTier(group.primary) === 'quiet')
            .map((group) => group.primary);
          return (
            <section className="pier-quota-device pier-q-device" key={entry.deviceId}>
              <div className="pier-q-device-head">
                <h3>{entry.deviceName}</h3>
                {entry.lastSeen && (
                  <span
                    className={`pier-q-device-meta${entry.online === false || entry.status === 'offline' ? ' is-offline' : ''}`}
                    title={entry.lastSeen}
                  >
                    {entry.online === false || entry.status === 'offline'
                      ? en
                        ? 'Offline · '
                        : '离线 · '
                      : en
                        ? 'Seen · '
                        : '在线 · '}
                    {formatRelativeSyncTime(entry.lastSeen, locale)}
                  </span>
                )}
                {deviceStatusLabel(entry.status) && (
                  <span className="pier-q-device-status">{deviceStatusLabel(entry.status)}</span>
                )}
              </div>
              {cardGroups.length > 0 && (
                <div className="pier-quota-grid pier-q-grid">
                  {cardGroups.map((group) => {
                    const refreshTarget = refreshable.has(quotaTargetKey(group.primary.target))
                      ? group.primary
                      : (group.members.find((member) =>
                          refreshable.has(quotaTargetKey(member.target)),
                        ) ?? group.primary);
                    const isPending = group.members.some((member) =>
                      pending.has(quotaTargetKey(member.target)),
                    );
                    return (
                      <PierQuotaCard
                        key={group.key}
                        view={group.primary}
                        sharedMembers={group.members}
                        titleOverride={sharedGroupTitle(group)}
                        sharedBadge={sharedGroupBadgeLabel(group, locale)}
                        locale={locale}
                        now={now}
                        pending={isPending}
                        canRefresh={refreshable.has(quotaTargetKey(refreshTarget.target))}
                        onRefresh={() => {
                          void refresh(refreshTarget);
                        }}
                      />
                    );
                  })}
                </div>
              )}
              <QuotaOtherChannels
                views={quietViews}
                now={now}
                pending={pending}
                refreshable={refreshable}
                locale={locale}
                onRefresh={(view) => {
                  void refresh(view);
                }}
              />
              {entry.views.length === 0 && (
                <p>
                  {entry.status === 'hidden'
                    ? en
                      ? 'Account quota hidden'
                      : '账户额度已隐藏'
                    : entry.status === 'unsupported'
                      ? en
                        ? 'Node needs quota support'
                        : '节点尚不支持额度查询'
                      : entry.status === 'offline'
                        ? en
                          ? 'Device offline'
                          : '设备离线'
                        : en
                          ? 'No account quota observed'
                          : '尚无账户额度观测'}
                </p>
              )}
            </section>
          );
        })}
      {data?.devices.length === 0 && (
        <p>{en ? 'No authorized quota devices' : '暂无已授权的额度设备'}</p>
      )}
    </section>
  );
}
