import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import {
  CONTRACT_PRIMITIVES,
  MORPH_SESSIONS,
  MORPH_TABS,
  type MorphModeId,
  type MorphSessionItem,
} from './build-ade-data.ts';
import { BuildAdeApprovalOverlay } from './BuildAdeApprovalOverlay.tsx';
import { resolveDocImageUrl, type DocsOverlayManifest } from './catalog.ts';

const APPROVAL_SESSION_ID = 'starlight-approval';

export function BuildAdeMorphDemo({
  locale,
  isEn,
  base,
  overlay,
  imagesBasePending = false,
}: {
  locale: UiLocale;
  isEn: boolean;
  base: string;
  overlay: DocsOverlayManifest | null;
  imagesBasePending?: boolean;
}) {
  const [mode, setMode] = useState<MorphModeId>('kanban');
  const [onlyCoordinators, setOnlyCoordinators] = useState(false);
  const [sessions, setSessions] = useState<readonly MorphSessionItem[]>(() => MORPH_SESSIONS);
  const [selectedWbId, setSelectedWbId] = useState<string>(MORPH_SESSIONS[0].id);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [approvalOutcome, setApprovalOutcome] = useState<'pending' | 'approved' | 'followed-up'>(
    'pending',
  );
  const [dragOverWorking, setDragOverWorking] = useState(false);

  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const kanbanShellRef = useRef<HTMLDivElement | null>(null);
  const approvalTargetSessionIdRef = useRef<string>(APPROVAL_SESSION_ID);
  const approvalTriggerKindRef = useRef<'button' | 'card'>('button');
  const isDraggingCardRef = useRef(false);
  const wasOverlayOpenRef = useRef(false);

  const closeOverlay = useCallback(() => {
    setOverlayOpen(false);
  }, []);

  const openOverlay = useCallback(
    (sessionId: string = APPROVAL_SESSION_ID, triggerKind: 'button' | 'card' = 'button') => {
      approvalTargetSessionIdRef.current = sessionId;
      approvalTriggerKindRef.current = triggerKind;
      setOverlayOpen(true);
    },
    [],
  );

  useLayoutEffect(() => {
    if (wasOverlayOpenRef.current && !overlayOpen) {
      const targetId = approvalTargetSessionIdRef.current;
      const shell = kanbanShellRef.current;
      const preferredTarget =
        approvalTriggerKindRef.current === 'card'
          ? (shell?.querySelector<HTMLElement>(`[data-testid="ade-kb-card-${targetId}"]`) ??
            shell?.querySelector<HTMLElement>(`[data-morph-card-id="${targetId}"]`))
          : shell?.querySelector<HTMLElement>(`[data-morph-card-id="${targetId}"]`);
      if (preferredTarget && preferredTarget.isConnected) {
        preferredTarget.focus();
      } else {
        shell
          ?.querySelector<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])')
          ?.focus();
      }
    }
    wasOverlayOpenRef.current = overlayOpen;
  }, [overlayOpen]);

  const applyApprovalDecision = useCallback((outcome: 'approved' | 'followed-up') => {
    setApprovalOutcome(outcome);
    setSessions((prev) =>
      prev.map((item) => {
        if (item.id !== APPROVAL_SESSION_ID || !item.approvalDetail) return item;
        return {
          ...item,
          status: 'working',
          stageLabel:
            outcome === 'approved'
              ? item.approvalDetail.approvedStageLabel
              : item.approvalDetail.followUpStageLabel,
          summary:
            outcome === 'approved'
              ? item.approvalDetail.approvedReply
              : item.approvalDetail.followUpReply,
          updatedAgo: { zh: '刚刚', en: 'just now' },
        };
      }),
    );
  }, []);

  const resetDemoState = useCallback(() => {
    setApprovalOutcome('pending');
    setSessions(MORPH_SESSIONS);
  }, []);

  const filteredSessions = useMemo(
    () => (onlyCoordinators ? sessions.filter((s) => s.isCoordinator) : sessions),
    [onlyCoordinators, sessions],
  );

  const columns = useMemo(() => {
    const working = filteredSessions.filter((s) => s.status === 'working');
    const waiting = filteredSessions.filter((s) => s.status === 'waiting');
    const done = filteredSessions.filter((s) => s.status === 'done');
    return { working, waiting, done };
  }, [filteredSessions]);

  const totalCounts = useMemo(
    () => ({
      working: sessions.filter((s) => s.status === 'working').length,
      waiting: sessions.filter((s) => s.status === 'waiting').length,
      done: sessions.filter((s) => s.status === 'done').length,
    }),
    [sessions],
  );

  const selectedWbSession = sessions.find((s) => s.id === selectedWbId) ?? sessions[0];
  const approvalSession = sessions.find((s) => s.id === APPROVAL_SESSION_ID) ?? sessions[2];

  const worldImageUrl = resolveDocImageUrl(
    `plugins-matters-vs-world${isEn ? '.en.png' : '.png'}`,
    base,
    overlay,
  );

  const handleTabKeyDown = (event: React.KeyboardEvent, index: number) => {
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight') nextIdx = (index + 1) % MORPH_TABS.length;
    else if (event.key === 'ArrowLeft')
      nextIdx = (index - 1 + MORPH_TABS.length) % MORPH_TABS.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = MORPH_TABS.length - 1;
    if (nextIdx === null) return;
    event.preventDefault();
    setMode(MORPH_TABS[nextIdx].id);
    tabRefs.current[nextIdx]?.focus();
  };

  const renderKanbanCard = (item: MorphSessionItem) => {
    const isApprovalCard = item.id === APPROVAL_SESSION_ID;
    const isWaiting = item.status === 'waiting';
    return (
      <div
        key={item.id}
        className={
          'ade-kb-card' + (isWaiting ? ' is-waiting' : '') + (isApprovalCard ? ' is-clickable' : '')
        }
        data-testid={`ade-kb-card-${item.id}`}
        data-session-status={item.status}
        role={isApprovalCard ? 'button' : undefined}
        tabIndex={isApprovalCard ? 0 : undefined}
        draggable={isWaiting}
        onClick={
          isApprovalCard
            ? (e) => {
                if (isDraggingCardRef.current) return;
                if (
                  e.target instanceof Element &&
                  e.target !== e.currentTarget &&
                  e.target.closest('button, a, input, select, textarea')
                ) {
                  return;
                }
                openOverlay(item.id, 'card');
              }
            : undefined
        }
        onKeyDown={
          isApprovalCard
            ? (e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  openOverlay(item.id, 'card');
                }
              }
            : undefined
        }
        onDragStart={
          isWaiting
            ? (e) => {
                isDraggingCardRef.current = true;
                e.dataTransfer.setData('text/plain', item.id);
                e.dataTransfer.effectAllowed = 'move';
              }
            : undefined
        }
        onDragEnd={() => {
          isDraggingCardRef.current = false;
          setDragOverWorking(false);
        }}
      >
        <div className="ade-kb-card-top">
          <span className="ade-kb-matter">{item.matterTitle[locale]}</span>
          <span className="ade-kb-runtime">{item.runtime}</span>
        </div>
        <div className="ade-kb-title">
          {item.title[locale]}
          {item.isCoordinator && (
            <span className="ade-kb-role-badge">{isEn ? 'Lead' : '主控'}</span>
          )}
        </div>
        <p className="ade-kb-stage">{item.stageLabel[locale]}</p>
        <div className="ade-kb-meta">
          <span>{item.device}</span>
          <span>·</span>
          <span>{item.updatedAgo[locale]}</span>
        </div>
        {isApprovalCard && (
          <button
            type="button"
            className={'btn ade-kb-approve-btn' + (isWaiting ? ' btn-primary' : '')}
            data-testid="ade-kb-open-overlay"
            data-morph-card-id={item.id}
            onClick={(e) => {
              e.stopPropagation();
              openOverlay(item.id, 'button');
            }}
          >
            <Icon name={isWaiting ? 'shield' : 'check'} size={12} />
            <span>
              {isWaiting
                ? isEn
                  ? 'Open <PierSessionOverlay /> to Approve'
                  : '点开原生浮层拍板 / 追问'
                : isEn
                  ? 'Approved · View Overlay'
                  : '已放行 · 查看审批记录'}
            </span>
          </button>
        )}
      </div>
    );
  };

  return (
    <section className="ade-morph-shell" data-testid="ade-morph-demo">
      <div className="ade-morph-head">
        <div className="ade-morph-head-copy">
          <h2>
            {isEn
              ? 'Same 5 Live Sessions × 3 ADE Skins in One Click'
              : '同一批实时会话 × 3 种 ADE 形态一键换壳'}
          </h2>
          <p>
            {isEn
              ? 'Zero backend changes. Switch tabs to see the exact same 5 multi-matter sessions rendered as the default workbench, a 3-column command Kanban, or a 2.5D game world.'
              : '不改一行后端。点上方标签，亲眼看这 5 条跨设备多事项会话如何在零改底座的前提下秒切 3 种截然不同的 ADE。'}
          </p>
        </div>

        <div
          className="ade-morph-tabs"
          role="tablist"
          aria-label={isEn ? 'ADE morphology switcher' : 'ADE 形态切换'}
        >
          {MORPH_TABS.map((tab, idx) => {
            const active = tab.id === mode;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                id={`ade-morph-tab-${tab.id}`}
                aria-selected={active}
                aria-controls={`ade-morph-panel-${tab.id}`}
                tabIndex={active ? 0 : -1}
                data-testid={`ade-morph-tab-${tab.id}`}
                className={'ade-morph-tab' + (active ? ' is-active' : '')}
                onClick={() => setMode(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                <span className="ade-morph-tab-num">{tab.num}</span>
                <span>{tab.label[locale]}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div
        className="ade-morph-stage"
        role="tabpanel"
        id={`ade-morph-panel-${mode}`}
        aria-labelledby={`ade-morph-tab-${mode}`}
        data-testid={`ade-morph-panel-${mode}`}
      >
        {mode === 'workbench' && (
          <div className="ade-wb-preview">
            <aside className="ade-wb-rail">
              <div className="ade-wb-rail-head">
                <span>
                  {isEn
                    ? `Matters & Live Sessions (${sessions.length})`
                    : `事项树与实时会话（${sessions.length}）`}
                </span>
                <span className="ade-live-pill">SSE</span>
              </div>
              <div className="ade-wb-list">
                {sessions.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={
                      'ade-wb-item' + (item.id === selectedWbSession.id ? ' is-active' : '')
                    }
                    data-testid={`ade-wb-item-${item.id}`}
                    data-session-status={item.status}
                    onClick={() => setSelectedWbId(item.id)}
                  >
                    <span className={`ade-status-dot is-${item.status}`} aria-hidden="true" />
                    <span className="ade-wb-item-text">
                      <strong>{item.title[locale]}</strong>
                      <small>
                        {item.matterTitle[locale]} · {item.runtime}
                      </small>
                    </span>
                  </button>
                ))}
              </div>
            </aside>
            <div className="ade-wb-main" data-selected-status={selectedWbSession.status}>
              <div className="ade-wb-main-top">
                <div>
                  <span className="ade-wb-matter-tag">{selectedWbSession.matterTitle[locale]}</span>
                  <h3>{selectedWbSession.title[locale]}</h3>
                </div>
                <span className="ade-wb-device-pill">
                  <Icon name="device" size={12} />
                  <span>
                    {selectedWbSession.device} · {selectedWbSession.runtime}
                  </span>
                </span>
              </div>
              <div className="ade-wb-bubble">
                <div className="ade-wb-bubble-head">
                  <span className={`ade-status-dot is-${selectedWbSession.status}`} />
                  <strong>{selectedWbSession.stageLabel[locale]}</strong>
                  <span>{selectedWbSession.updatedAgo[locale]}</span>
                </div>
                <p>{selectedWbSession.summary[locale]}</p>
              </div>
              <div className="ade-wb-memory-card">
                <div className="ade-wb-memory-title">
                  <Icon name="layers" size={13} />
                  <span>
                    {isEn
                      ? 'Shared Matter Memory (Pulled on Demand)'
                      : '事项共享记忆（按需拉取 · 零 Prompt 注入）'}
                  </span>
                </div>
                <ul>
                  <li>
                    {isEn
                      ? 'No fallback masking — trace defects to the first incorrect fact.'
                      : '源头修复原则：禁止旁路兜底掩盖主链异常。'}
                  </li>
                  <li>
                    {isEn
                      ? 'Serial regression gate (--test-concurrency=1) before local commit.'
                      : '本地回归测试统一串行门禁（--test-concurrency=1）后再提交。'}
                  </li>
                </ul>
              </div>
            </div>
          </div>
        )}

        {mode === 'kanban' && (
          <div className="ade-kb-shell" ref={kanbanShellRef}>
            <div className="ade-kb-toolbar">
              <div className="ade-kb-toolbar-left">
                <span className="ade-kb-badge">
                  {isEn
                    ? '5-file pure-frontend WorkspaceView'
                    : '5 文件纯前端 WorkspaceView 实时示例'}
                </span>
                <span className="ade-kb-count">
                  {isEn
                    ? `${filteredSessions.length} sessions visible`
                    : `当前展示 ${filteredSessions.length} 条会话`}
                </span>
              </div>
              <div className="ade-kb-toolbar-actions">
                {approvalOutcome !== 'pending' && (
                  <button
                    type="button"
                    className="quiet-link-btn"
                    data-testid="ade-kb-reset-demo"
                    onClick={resetDemoState}
                  >
                    <Icon name="refresh" size={12} />
                    <span>{isEn ? 'Reset demo' : '重置演示'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className={'ade-kb-filter-btn' + (onlyCoordinators ? ' is-active' : '')}
                  aria-pressed={onlyCoordinators}
                  data-testid="ade-kb-filter-coordinators"
                  onClick={() => setOnlyCoordinators((v) => !v)}
                >
                  <Icon name="filter" size={12} />
                  <span>{isEn ? 'Coordinators only' : '仅看主控'}</span>
                </button>
              </div>
            </div>

            <div className="ade-kb-columns">
              <div
                className={'ade-kb-col' + (dragOverWorking ? ' is-drop-target' : '')}
                data-testid="ade-kb-col-working"
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  setDragOverWorking(true);
                }}
                onDragLeave={() => setDragOverWorking(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOverWorking(false);
                  const droppedId = e.dataTransfer.getData('text/plain');
                  if (droppedId === APPROVAL_SESSION_ID && approvalOutcome === 'pending') {
                    openOverlay(droppedId);
                  }
                }}
              >
                <div className="ade-kb-col-head">
                  <span className="ade-status-dot is-working" />
                  <strong>{isEn ? 'Working' : '干活中'}</strong>
                  <span className="ade-kb-col-num" data-testid="ade-kb-count-working">
                    {columns.working.length}
                  </span>
                </div>
                <div className="ade-kb-col-body">
                  {columns.working.length > 0 ? (
                    columns.working.map(renderKanbanCard)
                  ) : (
                    <div className="ade-kb-empty">
                      {isEn ? 'No matching sessions' : '当前过滤无会话'}
                    </div>
                  )}
                </div>
              </div>

              <div className="ade-kb-col is-highlight" data-testid="ade-kb-col-waiting">
                <div className="ade-kb-col-head">
                  <span className="ade-status-dot is-waiting" />
                  <strong>{isEn ? 'Waiting for Decision' : '待拍板'}</strong>
                  <span className="ade-kb-col-num" data-testid="ade-kb-count-waiting">
                    {columns.waiting.length}
                  </span>
                </div>
                <div className="ade-kb-col-body">
                  {columns.waiting.length > 0 ? (
                    columns.waiting.map(renderKanbanCard)
                  ) : (
                    <div className="ade-kb-empty">
                      {approvalOutcome !== 'pending'
                        ? isEn
                          ? 'All approvals cleared — moved to Working.'
                          : '待拍板已清零，会话已切入「干活中」。'
                        : isEn
                          ? 'No coordinator waiting'
                          : '无主控待拍板（取消过滤可看子会话）'}
                    </div>
                  )}
                </div>
              </div>

              <div className="ade-kb-col" data-testid="ade-kb-col-done">
                <div className="ade-kb-col-head">
                  <span className="ade-status-dot is-done" />
                  <strong>{isEn ? 'Done Today' : '今日已完工'}</strong>
                  <span className="ade-kb-col-num" data-testid="ade-kb-count-done">
                    {columns.done.length}
                  </span>
                </div>
                <div className="ade-kb-col-body">
                  {columns.done.length > 0 ? (
                    columns.done.map(renderKanbanCard)
                  ) : (
                    <div className="ade-kb-empty">
                      {isEn ? 'No matching sessions' : '当前过滤无会话'}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="ade-kb-health" data-testid="ade-kb-health-bar">
              <span>
                <span className="ade-status-dot is-working" />
                {isEn ? 'Mesh: 3/3 devices online' : '跨机联邦：3/3 台在线'}
              </span>
              <span>{isEn ? 'Quota health: 82% remaining' : '通道健康额度：剩余 82%'}</span>
              <span className="ade-kb-quota-track" aria-hidden="true">
                <span className="ade-kb-quota-fill" />
              </span>
              <span>{isEn ? 'Cache hit: 94%' : 'Prompt 缓存命中：94%'}</span>
            </div>

            {overlayOpen && (
              <BuildAdeApprovalOverlay
                session={approvalSession}
                locale={locale}
                isEn={isEn}
                outcome={approvalOutcome}
                onApprove={() => applyApprovalDecision('approved')}
                onFollowUp={() => applyApprovalDecision('followed-up')}
                onReset={resetDemoState}
                onClose={closeOverlay}
              />
            )}
          </div>
        )}

        {mode === 'world' && (
          <div className="ade-world-preview">
            <div className="ade-world-callout" data-testid="ade-world-callout">
              <Icon name="sparkles" size={15} />
              <p>
                {isEn
                  ? `Official plugin example only (${totalCounts.working} working · ${totalCounts.waiting} waiting · ${totalCounts.done} done) — on the exact same open substrate, you can build a spaceship cockpit, pixel cafe, maritime radar, or any UI you imagine.`
                  : `仅为官方插件示例（当前同步：干活中 ${totalCounts.working} · 待拍板 ${totalCounts.waiting} · 已完工 ${totalCounts.done}）——基于同一套开放底座，你可以做成太空舱、像素咖啡馆、航海雷达或任何你想要的界面。`}
              </p>
            </div>
            <div className="ade-world-shot">
              {imagesBasePending ? (
                <span
                  className="gallery-shot-placeholder"
                  aria-hidden="true"
                  style={{ display: 'block', aspectRatio: '16 / 9', width: '100%' }}
                />
              ) : (
                <img
                  src={worldImageUrl}
                  alt={
                    isEn
                      ? 'Pier World 2.5D official plugin demo built on the same AI Pier substrate'
                      : '基于同一套 AI Pier 开放底座构建的 Pier World 2.5D 官方插件示例'
                  }
                  loading="lazy"
                />
              )}
            </div>
          </div>
        )}
      </div>

      <div className="ade-contract-bar" data-testid="ade-contract-bar">
        <span className="ade-contract-label">
          {isEn ? 'Shared substrate contract:' : '3 种形态共享同一组底座原语：'}
        </span>
        <div className="ade-contract-pills">
          {CONTRACT_PRIMITIVES.map((item) => (
            <code key={item}>{item}</code>
          ))}
        </div>
      </div>
    </section>
  );
}
