import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import type { StandbyCandidate } from '../model.ts';
import { shortStandbyLabel, useStandbySnapshot, type StandbyWebStore } from './store.ts';

interface HeaderCapsuleProps {
  host: PierWebPluginHost;
  store: StandbyWebStore;
  session: Session;
  isEn: boolean;
  compact: boolean;
}

interface PopoverCoords {
  top: number;
  right: number;
}

export function HeaderCapsule({ host, store, session, isEn, compact }: HeaderCapsuleProps) {
  const snap = useStandbySnapshot(store);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | undefined>();
  const [coords, setCoords] = useState<PopoverCoords | undefined>();
  const btnRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const duty = store.findActiveDutyForSession(session.id);
  const hasPool = (snap.policy?.priorityPool.length ?? 0) > 0;

  useEffect(() => {
    setOpen(false);
    setErrorMsg(undefined);
  }, [session.id]);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const updatePosition = () => {
      const rect = btnRef.current?.getBoundingClientRect();
      if (!rect) return;
      const top = Math.min(window.innerHeight - 120, Math.max(8, rect.bottom + 6));
      const right = Math.max(12, window.innerWidth - rect.right);
      setCoords({ top, right });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (btnRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  // Avoid duplicating Core's native SessionGroupSwitcher in the topbar when grouped.
  if (compact || duty?.groupId) return null;
  if (!duty && !hasPool) return null;

  const isRecovered = duty?.status === 'origin_recovered';
  const shortName = duty ? shortStandbyLabel(duty.standbyLabel, duty.standbyModel) : '';

  const pillText = duty
    ? isRecovered
      ? isEn
        ? 'Origin ready'
        : '原号已恢复'
      : isEn
        ? `Standby · ${shortName}`
        : `顶班中 · ${shortName}`
    : isEn
      ? 'Switch'
      : '换号';

  const currentChannelKey = duty
    ? duty.standbyChannelKey
    : `${session.agent}:${session.provider || 'native'}`;

  const poolCandidates: StandbyCandidate[] = [];
  const seen = new Set<string>();
  const byId = new Map(snap.candidates.map((c) => [c.id, c]));
  const byChannel = new Map(snap.candidates.map((c) => [`${c.agent}:${c.provider}`, c]));

  for (const entry of snap.policy?.priorityPool ?? []) {
    const chKey = `${entry.agent}:${entry.provider}`;
    if (seen.has(chKey)) continue;
    seen.add(chKey);
    const live = byId.get(entry.id) ?? byChannel.get(chKey);
    if (live) {
      poolCandidates.push(live);
    } else {
      poolCandidates.push({
        id: entry.id,
        label: entry.label,
        shortLabel: shortStandbyLabel(entry.label, entry.model),
        agent: entry.agent,
        agentLabel: entry.agent,
        provider: entry.provider,
        providerLabel: entry.provider,
        ...(entry.model && { model: entry.model }),
        ...(entry.effort && { effort: entry.effort }),
        ...(entry.trustDomain && { trustDomain: entry.trustDomain }),
        mode: entry.provider === 'native' ? 'native' : 'proxy',
        status: 'available',
        inPool: true,
      });
    }
  }
  for (const c of snap.candidates) {
    const chKey = `${c.agent}:${c.provider}`;
    if (seen.has(chKey)) continue;
    seen.add(chKey);
    poolCandidates.push(c);
  }

  const handleReturn = async () => {
    if (!duty || busy) return;
    setBusy(true);
    setErrorMsg(undefined);
    try {
      const res = await store.returnToOrigin({ dutyId: duty.id });
      setOpen(false);
      if (res.newSessionId) host.selectSession(res.newSessionId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : isEn ? 'Switch failed' : '切回原号失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSwitch = async (cand: StandbyCandidate) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(undefined);
    try {
      const res = await store.switchChannel({
        sessionId: session.id,
        candidateId: cand.id,
      });
      setOpen(false);
      if (res.newSessionId) host.selectSession(res.newSessionId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : isEn ? 'Switch failed' : '换号失败');
    } finally {
      setBusy(false);
    }
  };

  const pillClass =
    'pstb-capsule' +
    (duty ? (isRecovered ? ' is-recovered' : ' is-duty') : ' is-idle') +
    (compact ? ' is-compact' : '');

  const isNarrow = typeof window !== 'undefined' && window.innerWidth <= 640;
  const desktopStyle =
    !isNarrow && coords ? { top: `${coords.top}px`, right: `${coords.right}px` } : undefined;

  return (
    <div className="pstb-header-wrap">
      <button
        ref={btnRef}
        type="button"
        className={pillClass}
        data-standby-capsule="true"
        data-testid={compact ? 'standby-compact-capsule' : 'standby-header-capsule'}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={(e) => {
          e.stopPropagation();
          if (!open) void store.refresh();
          setOpen((v) => !v);
        }}
      >
        <i className="pstb-capsule-dot" aria-hidden="true" />
        <span className="pstb-capsule-text">{pillText}</span>
        <span className="pstb-capsule-caret" aria-hidden="true">
          {open ? '▴' : '▾'}
        </span>
      </button>

      {open &&
        createPortal(
          <>
            <div
              className="pstb-sheet-backdrop"
              aria-hidden="true"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
              }}
            />
            <div
              ref={popoverRef}
              className="pstb-popover"
              style={desktopStyle}
              role="dialog"
              aria-label={isEn ? 'Switch backup channel' : '切换当前对话账号'}
              data-testid="standby-switch-popover"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="pstb-popover-head">
                <strong>{isEn ? 'Switch channel' : '切换当前对话账号'}</strong>
                <span className="pstb-muted">
                  {isEn
                    ? 'Carries over your latest progress seamlessly.'
                    : '切换后自动带走最新进展，不用重复交代背景'}
                </span>
              </div>

              {duty && isRecovered && (
                <div className="pstb-popover-return">
                  <div className="pstb-pool-info">
                    <strong>{duty.originLabel}</strong>
                    <span className="pstb-pool-sub">
                      {isEn ? 'Quota recovered · Ready to return' : '额度已恢复 · 点此一键切回'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="pstb-btn-return"
                    data-testid="standby-popover-return-btn"
                    disabled={busy}
                    onClick={() => void handleReturn()}
                  >
                    {isEn ? 'Return' : '切回原号'}
                  </button>
                </div>
              )}

              <div className="pstb-popover-list">
                {poolCandidates.map((cand) => {
                  const chKey = `${cand.agent}:${cand.provider}`;
                  const isCurrent = chKey === currentChannelKey;
                  const isCooling = cand.status === 'cooling';
                  return (
                    <button
                      key={cand.id}
                      type="button"
                      className={
                        'pstb-popover-item' +
                        (isCurrent ? ' is-current' : '') +
                        (isCooling ? ' is-cooling' : '')
                      }
                      data-testid={`standby-switch-option-${cand.id}`}
                      disabled={busy || isCurrent}
                      onClick={() => void handleSwitch(cand)}
                    >
                      <div className="pstb-pool-info">
                        <strong>{cand.label}</strong>
                        <span className="pstb-pool-sub">
                          {isCurrent
                            ? duty
                              ? isEn
                                ? 'Currently on standby'
                                : '当前正在顶班'
                              : isEn
                                ? 'Current channel'
                                : '当前使用中'
                            : isCooling
                              ? isEn
                                ? 'Cooling down'
                                : '冷却中'
                              : isEn
                                ? 'Available'
                                : '可用'}
                        </span>
                      </div>
                      <span
                        className={
                          'pstb-option-tag ' +
                          (isCurrent ? 'is-current' : isCooling ? 'is-cooling' : 'is-available')
                        }
                      >
                        {isCurrent
                          ? isEn
                            ? 'Active'
                            : '顶班中'
                          : isCooling
                            ? isEn
                              ? 'Cooling'
                              : '冷却中'
                            : isEn
                              ? 'Switch'
                              : '可用'}
                      </span>
                    </button>
                  );
                })}
              </div>

              {errorMsg && (
                <div className="pstb-feedback is-error" role="alert">
                  {errorMsg}
                </div>
              )}
            </div>
          </>,
          document.body,
        )}
    </div>
  );
}
