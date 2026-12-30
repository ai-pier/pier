import { useCallback, useEffect, useRef, useState } from 'react';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { SuccessionClient } from '../client.ts';
import type { SuccessionProposal } from '../model.ts';
import { actionErrorNote, extractErrorCode, failureNote } from './history.ts';

export interface ComposerBannerProps {
  host: PierWebPluginHost;
  sessionId: string;
  isEn: boolean;
  catalogRevision?: number;
}

function formatCountdown(targetIso: string | null, nowMs: number, isEn: boolean): string {
  if (!targetIso) {
    return isEn
      ? 'Remind only (uncalibrated model — will not auto-switch)'
      : '仅提醒（当前模型待实测校准，不会自动换代）';
  }
  const diffMs = Math.max(0, Date.parse(targetIso) - nowMs);
  const totalSec = Math.ceil(diffMs / 1000);
  if (totalSec <= 0) return isEn ? 'Ready on quiet window' : '已到窗，等待空闲静默期自动换代';
  const mins = Math.max(1, Math.ceil(totalSec / 60));
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMin = mins % 60;
    return isEn
      ? `Auto-switch in ${hrs}h ${remMin}m on idle`
      : `若 ${hrs} 小时 ${remMin} 分钟内未操作将在空闲时自动换代`;
  }
  return isEn ? `Auto-switch in ${mins}m on idle` : `若 ${mins} 分钟内未操作将在空闲时自动换代`;
}

export function ComposerBanner({ host, sessionId, isEn, catalogRevision }: ComposerBannerProps) {
  const [proposal, setProposal] = useState<SuccessionProposal | null>(null);
  const [redirectTo, setRedirectTo] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'execute' | 'snooze' | 'skip' | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef(sessionId);
  const actionGenRef = useRef(0);
  activeSessionIdRef.current = sessionId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeSessionIdRef.current = sessionId;
    actionGenRef.current += 1;
    setProposal(null);
    setRedirectTo(null);
    setBusyAction(null);
    setErrorText(null);
  }, [sessionId]);

  const fetchLatest = useCallback(async () => {
    const client = new SuccessionClient(host);
    return client.listProposals({ sessionId, limit: 1 });
  }, [host, sessionId]);

  useEffect(() => {
    let cancelled = false;
    void fetchLatest()
      .then((res) => {
        if (cancelled || !mountedRef.current || activeSessionIdRef.current !== sessionId) return;
        setRedirectTo(res.redirect?.targetSessionId ?? null);
        const latest = res.proposals[0] ?? null;
        setProposal(
          latest && (latest.status === 'reminded' || latest.status === 'failed') ? latest : null,
        );
        setErrorText(null);
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current) return;
        console.warn(
          'Pier succession banner failed to load:',
          extractErrorCode(err) ?? 'load_failed',
        );
      });
    return () => {
      cancelled = true;
    };
  }, [fetchLatest, catalogRevision, sessionId]);

  useEffect(() => {
    if (!proposal || proposal.status !== 'reminded' || !proposal.autoExecuteAt) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 10_000);
    return () => window.clearInterval(id);
  }, [proposal]);

  if (redirectTo) {
    return (
      <div className="psuc-banner psuc-banner-retired" data-testid="succession-retired-banner">
        <div className="psuc-banner-main">
          <span className="psuc-badge psuc-badge-info">{isEn ? 'Retired' : '已退休交接'}</span>
          <span className="psuc-banner-text">
            {isEn
              ? 'This coordinator has retired and handed over to the next generation.'
              : '该主控已退休交接给新一代主控，后续子会话回调与跨会话消息将自动转投。'}
          </span>
        </div>
        <div className="psuc-banner-actions">
          <button
            type="button"
            className="psuc-btn psuc-btn-primary"
            data-testid="succession-jump-successor"
            onClick={() => {
              if (host.previewSession) host.previewSession(redirectTo);
              else host.selectSession(redirectTo);
            }}
          >
            {isEn ? 'Open Successor' : '跳转新主控'}
          </button>
        </div>
      </div>
    );
  }

  if (!proposal) return null;

  const runAction = async (kind: 'execute' | 'snooze' | 'skip') => {
    const capturedSessionId = sessionId;
    const capturedGen = ++actionGenRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      activeSessionIdRef.current === capturedSessionId &&
      actionGenRef.current === capturedGen;

    setBusyAction(kind);
    setErrorText(null);
    try {
      const client = new SuccessionClient(host);
      if (kind === 'execute') {
        const res = await client.executeProposal(proposal.id);
        host.refreshCatalog();
        if (!isCurrent()) return;
        const updated = res.proposal;
        if (updated.status === 'completed') {
          setProposal(null);
          setRedirectTo(updated.toSessionId ?? null);
          if (updated.toSessionId) {
            host.selectSession(updated.toSessionId);
          }
        } else if (updated.status === 'failed') {
          setProposal(updated);
        } else {
          setProposal(updated.status === 'reminded' ? updated : null);
        }
      } else if (kind === 'snooze') {
        await client.snoozeProposal(proposal.id, 240);
        if (!isCurrent()) return;
        setProposal(null);
      } else {
        await client.skipProposal(proposal.id);
        host.refreshCatalog();
        if (!isCurrent()) return;
        setProposal(null);
      }
    } catch (err) {
      if (!isCurrent()) return;
      setErrorText(actionErrorNote(err, isEn));
    } finally {
      if (isCurrent()) {
        setBusyAction(null);
      }
    }
  };

  if (proposal.status === 'failed') {
    return (
      <div
        className="psuc-banner psuc-banner-failed"
        role="alert"
        data-testid="succession-failed-banner"
        data-error-code={proposal.errorCode ?? 'succession_failed'}
      >
        <div className="psuc-banner-main">
          <span className="psuc-badge psuc-badge-danger">
            {isEn ? 'Handover failed' : '换代失败'}
          </span>
          <div className="psuc-banner-copy">
            <div className="psuc-banner-title" data-testid="succession-failed-reason">
              {failureNote(proposal, isEn)}
            </div>
            {errorText && (
              <div className="psuc-error" data-testid="succession-action-error">
                {errorText}
              </div>
            )}
          </div>
        </div>
        <div className="psuc-banner-actions">
          <button
            type="button"
            className="psuc-btn psuc-btn-primary"
            disabled={busyAction !== null}
            data-testid="succession-retry-failed"
            onClick={() => void runAction('execute')}
          >
            {busyAction === 'execute'
              ? isEn
                ? 'Retrying…'
                : '重试中…'
              : isEn
                ? 'Retry'
                : '重试换代'}
          </button>
          <button
            type="button"
            className="psuc-btn psuc-btn-ghost"
            disabled={busyAction !== null}
            data-testid="succession-dismiss-failed"
            onClick={() => void runAction('skip')}
          >
            {isEn ? 'Dismiss' : '知道了'}
          </button>
        </div>
      </div>
    );
  }

  const isAutoMode = proposal.profileMode === 'auto' && Boolean(proposal.autoExecuteAt);

  return (
    <div
      className="psuc-banner psuc-banner-reminded"
      data-testid="succession-reminded-banner"
      data-mode={isAutoMode ? 'auto' : 'remind_only'}
    >
      <div className="psuc-banner-main">
        <span className={`psuc-badge ${isAutoMode ? 'psuc-badge-warning' : 'psuc-badge-info'}`}>
          {isAutoMode ? (isEn ? 'Auto-Succession' : '建议换代') : isEn ? 'Remind Only' : '仅提醒'}
        </span>
        <div className="psuc-banner-copy">
          <div className="psuc-banner-title">
            <span>{formatCountdown(isAutoMode ? proposal.autoExecuteAt : null, nowMs, isEn)}</span>
          </div>
          {proposal.triggeredReasons.length > 0 && (
            <div className="psuc-reasons">
              {proposal.triggeredReasons.map((reason, idx) => (
                <span key={idx} className="psuc-reason-pill">
                  {reason}
                </span>
              ))}
            </div>
          )}
          {errorText && (
            <div className="psuc-error" data-testid="succession-action-error">
              {errorText}
            </div>
          )}
        </div>
      </div>
      <div className="psuc-banner-actions">
        <button
          type="button"
          className="psuc-btn psuc-btn-primary"
          disabled={busyAction !== null}
          data-testid="succession-execute-now"
          onClick={() => void runAction('execute')}
        >
          {busyAction === 'execute'
            ? isEn
              ? 'Switching…'
              : '换代中…'
            : isEn
              ? 'Switch Now'
              : '立即换代交接'}
        </button>
        <button
          type="button"
          className="psuc-btn psuc-btn-secondary"
          disabled={busyAction !== null}
          data-testid="succession-snooze-4h"
          onClick={() => void runAction('snooze')}
        >
          {isEn ? 'Snooze 4h' : '暂缓 4 小时'}
        </button>
        <button
          type="button"
          className="psuc-btn psuc-btn-ghost"
          disabled={busyAction !== null}
          data-testid="succession-skip-once"
          onClick={() => void runAction('skip')}
        >
          {isEn ? 'Skip' : '本次跳过'}
        </button>
      </div>
    </div>
  );
}
