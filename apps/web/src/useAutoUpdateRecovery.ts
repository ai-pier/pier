import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PierClientError,
  type AutoUpdateExtensionKind,
  type AutoUpdateMode,
  type PierClient,
} from '@ai-pier/sdk';
import { useLocale } from './i18n.tsx';
import { isTransientOutage } from './restart-banner-utils.ts';

export type { AutoUpdateExtensionKind, AutoUpdateMode };

export interface PendingExtensionUpdateInfo {
  kind: AutoUpdateExtensionKind;
  id: string;
  packageName: string;
  currentVersion: string | null;
  latestVersion: string;
  registry?: string;
}

export interface AutoUpdateStatusInfo {
  enabled: boolean;
  mode: AutoUpdateMode;
  countdownSec: number;
  checkIntervalMin: number;
  idleGraceSec: number;
  includeExtensions: boolean;
  lastCheckedAt: string | null;
  lastKnownLatest: string | null;
  pendingExtensions: PendingExtensionUpdateInfo[];
  phase:
    | 'idle'
    | 'checking'
    | 'update_available'
    | 'scheduled'
    | 'deferred_busy'
    | 'updating'
    | 'failed';
  scheduledApplyAt: string | null;
  snoozedUntil: string | null;
  lastAttemptAt: string | null;
  lastUpgradedAt: string | null;
  lastUpgradedVersion: string | null;
  lastError: string | null;
  pausedUntil: string | null;
  skippedVersions: string[];
  currentVersion: string;
  eligible: boolean;
  ineligibleReason: string | null;
  ineligibleMessage: string | null;
  canSelfRestart: boolean;
  hasUpdate: boolean;
  expectedReturnSec: number;
}

export type AutoUpdateApplyPhase = 'idle' | 'submitting' | 'waiting' | 'recovered' | 'error';

export const AUTO_UPDATE_QUERY_KEY = ['system', 'auto-update'] as const;

const FIRST_POLL_DELAY_MS = 1500;
const MAX_POLL_DELAY_MS = 6000;
const WAIT_DEADLINE_MS = 180_000;
const ACTIVE_SYNC_INTERVAL_MS = 5000;

export function useAutoUpdateStatus(
  api: Pick<PierClient, 'requestJson'> | undefined,
  enabled: boolean,
  options: { syncWhenScheduled?: boolean } = {},
) {
  return useQuery<AutoUpdateStatusInfo>({
    queryKey: AUTO_UPDATE_QUERY_KEY,
    enabled: Boolean(api && enabled),
    staleTime: 60_000,
    retry: false,
    refetchInterval: options.syncWhenScheduled
      ? (query) => {
          const phase = query.state.data?.phase;
          return phase === 'scheduled' || phase === 'updating' ? ACTIVE_SYNC_INTERVAL_MS : false;
        }
      : false,
    queryFn: ({ signal }) =>
      api!.requestJson<AutoUpdateStatusInfo>('/api/system/auto-update', { signal }),
  });
}

export function formatAutoUpdateTime(iso: string | null, isEn: boolean): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString(isEn ? 'en-US' : 'zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function isFutureTimestamp(iso: string | null, nowMs = Date.now()): boolean {
  if (!iso) return false;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts > nowMs;
}

/**
 * Computes drift-free remaining countdown seconds directly from `Date.parse(targetIso) - Date.now()`,
 * ticking once per second only while an active target timestamp is present.
 */
export function useCountdownSeconds(targetIso: string | null): number | null {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!targetIso) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [targetIso]);

  if (!targetIso) return null;
  const targetMs = Date.parse(targetIso);
  if (!Number.isFinite(targetMs)) return null;
  return Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
}

export function useAutoUpdateRecovery(
  api: Pick<PierClient, 'requestJson'>,
  currentStatus: AutoUpdateStatusInfo | undefined,
) {
  const { pick } = useLocale();
  const cache = useQueryClient();
  const [applyPhase, setApplyPhase] = useState<AutoUpdateApplyPhase>('idle');
  const [applyError, setApplyError] = useState('');
  const [recoveredVersion, setRecoveredVersion] = useState<string | null>(null);
  const [confirmForceReason, setConfirmForceReason] = useState<string | null>(null);
  const runIdRef = useRef(0);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      runIdRef.current += 1;
      timers.forEach((id) => clearTimeout(id));
    };
  }, []);

  const deferMutation = useMutation({
    mutationFn: (input: { minutes?: number; skipVersion?: boolean }) =>
      api.requestJson<AutoUpdateStatusInfo>('/api/system/auto-update/defer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),
    onSuccess: (next) => {
      cache.setQueryData(AUTO_UPDATE_QUERY_KEY, next);
      setApplyError('');
      setConfirmForceReason(null);
    },
  });

  function schedule(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      const id = setTimeout(resolve, delayMs);
      timersRef.current.push(id);
    });
  }

  async function waitForRecovery(
    runId: number,
    before: {
      targetVersion: string | null;
      skipped: ReadonlySet<string>;
      lastUpgradedAt: string | null;
    },
  ) {
    const startedAt = Date.now();
    let delayMs = FIRST_POLL_DELAY_MS;
    let observedOutage = false;
    while (runId === runIdRef.current) {
      if (Date.now() - startedAt > WAIT_DEADLINE_MS) {
        setApplyPhase('error');
        setApplyError(
          pick(
            '等待服务恢复超时，请刷新页面或运行 pier status 查看更新结果。',
            'Timed out waiting for the service to come back. Refresh or run `pier status`.',
          ),
        );
        return;
      }
      await schedule(delayMs);
      if (runId !== runIdRef.current) return;
      try {
        const snapshot = await api.requestJson<AutoUpdateStatusInfo>('/api/system/auto-update');
        if (runId !== runIdRef.current) return;
        const addedSkip = snapshot.skippedVersions.some((v) => !before.skipped.has(v));
        if (snapshot.phase === 'failed' || addedSkip) {
          cache.setQueryData(AUTO_UPDATE_QUERY_KEY, snapshot);
          setApplyPhase('error');
          setApplyError(
            snapshot.lastError ||
              pick(
                '更新失败并已自动回滚至原版本，已加入跳过列表以避免循环重启。',
                'Update failed and rolled back automatically; the failing version was skipped.',
              ),
          );
          return;
        }
        const upgradeCompleted =
          snapshot.phase === 'idle' &&
          !snapshot.lastError &&
          snapshot.lastUpgradedAt !== null &&
          snapshot.lastUpgradedAt !== before.lastUpgradedAt &&
          (!before.targetVersion || snapshot.lastUpgradedVersion === before.targetVersion);
        if (upgradeCompleted) {
          cache.setQueryData(AUTO_UPDATE_QUERY_KEY, snapshot);
          setRecoveredVersion(snapshot.lastUpgradedVersion ?? snapshot.currentVersion);
          setApplyPhase('recovered');
          return;
        }
        if (observedOutage && snapshot.phase !== 'updating') {
          cache.setQueryData(AUTO_UPDATE_QUERY_KEY, snapshot);
          setApplyPhase('error');
          setApplyError(
            snapshot.lastError ||
              pick(
                '服务已恢复，但未确认升级完成，请检查更新日志或稍后重试。',
                'Service recovered without confirmed completion. Check logs or retry later.',
              ),
          );
          return;
        }
        delayMs = Math.min(delayMs * 2, MAX_POLL_DELAY_MS);
      } catch (error) {
        if (runId !== runIdRef.current) return;
        if (isTransientOutage(error)) {
          observedOutage = true;
          delayMs = Math.min(delayMs * 2, MAX_POLL_DELAY_MS);
          continue;
        }
        setApplyPhase('error');
        setApplyError(
          pick(
            '更新重启状态未知，请刷新页面确认。',
            'Update restart status unknown; please refresh.',
          ),
        );
        return;
      }
    }
  }

  async function applyNow(force = false) {
    const before = {
      targetVersion: currentStatus?.lastKnownLatest ?? null,
      skipped: new Set(currentStatus?.skippedVersions ?? []),
      lastUpgradedAt: currentStatus?.lastUpgradedAt ?? null,
    };
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    setApplyError('');
    setRecoveredVersion(null);
    setConfirmForceReason(null);
    setApplyPhase('submitting');
    try {
      const res = await api.requestJson<{ updating?: boolean; status?: AutoUpdateStatusInfo }>(
        '/api/system/auto-update/apply',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force }),
        },
      );
      if (runId !== runIdRef.current) return;
      if (res.updating === false) {
        if (res.status) cache.setQueryData(AUTO_UPDATE_QUERY_KEY, res.status);
        setApplyPhase('idle');
        return;
      }
    } catch (error) {
      if (
        error instanceof PierClientError &&
        error.status === 409 &&
        error.code === 'restart_in_progress'
      ) {
        // Another restart/upgrade is already in progress; join recovery polling.
      } else if (
        !force &&
        error instanceof PierClientError &&
        error.status === 409 &&
        (error.code === 'daemon_busy' || error.code === 'auto_update_backed_off')
      ) {
        setApplyPhase('idle');
        setConfirmForceReason(
          error.message ||
            pick(
              '当前存在活跃任务或处于退避保护期，确认要强制更新并重启吗？',
              'Active tasks or failure backoff detected. Force update and restart anyway?',
            ),
        );
        return;
      } else {
        setApplyPhase('error');
        setApplyError(
          error instanceof PierClientError && error.message
            ? error.message
            : pick('触发更新失败，请稍后重试。', 'Failed to start update. Please retry.'),
        );
        return;
      }
    }
    if (runId !== runIdRef.current) return;
    setApplyPhase('waiting');
    await waitForRecovery(runId, before);
  }

  const resetDefer = deferMutation.reset;
  const resetFeedback = useCallback(() => {
    setApplyPhase('idle');
    setApplyError('');
    setRecoveredVersion(null);
    setConfirmForceReason(null);
    resetDefer();
  }, [resetDefer]);

  return {
    applyPhase,
    applyError,
    recoveredVersion,
    confirmForceReason,
    setConfirmForceReason,
    applyNow,
    deferMutation,
    resetFeedback,
  };
}
