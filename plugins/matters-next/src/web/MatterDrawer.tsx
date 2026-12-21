import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Creation } from './api.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { Icon } from './Icon.tsx';
import { CreateMatterPanel } from './MatterCreatePanel.tsx';
import { MatterManageTab } from './MatterManageTab.tsx';
import { MatterMemoryTab } from './MatterMemoryTab.tsx';
import type { MattersWebStore } from './store.ts';

export function MatterDrawer({ store, isEn }: { store: MattersWebStore; isEn: boolean }) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const drawer = snap.drawer;

  useEffect(() => {
    if (!drawer) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !document.querySelector(
          '[data-pier-select-root].pier-select-popover, [data-pier-select-root].pier-select-sheet-backdrop',
        )
      ) {
        store.closeDrawer();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer, store]);

  if (!drawer) return null;

  return (
    <div
      className="mn-drawer-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) store.closeDrawer();
      }}
    >
      <aside
        className="mn-drawer"
        role="dialog"
        aria-modal="true"
        data-testid="mn-drawer"
        data-pier-floating-overlay="modal"
        aria-label={
          drawer.kind === 'create-matter'
            ? isEn
              ? 'New matter'
              : '新建事项'
            : isEn
              ? 'Matter details'
              : '事项详情'
        }
      >
        {drawer.kind === 'create-matter' ? (
          <CreateMatterPanel
            store={store}
            isEn={isEn}
            parentId={drawer.parentId}
            coordinatorSessionId={drawer.coordinatorSessionId}
          />
        ) : (
          <MatterDetailPanel
            store={store}
            isEn={isEn}
            matterId={drawer.matterId}
            initialTab={drawer.tab}
            defaultSupervisorId={drawer.defaultSupervisorId}
            sourceSessionId={drawer.sourceSessionId}
          />
        )}
      </aside>
    </div>
  );
}

function MatterDetailPanel({
  store,
  isEn,
  matterId,
  initialTab,
  defaultSupervisorId,
  sourceSessionId,
}: {
  store: MattersWebStore;
  isEn: boolean;
  matterId: string;
  initialTab: 'new-session' | 'memory' | 'manage';
  defaultSupervisorId?: string;
  sourceSessionId?: string;
}) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const matter = snap.matters.find((m) => m.id === matterId);
  const sessionsById = useMemo(
    () => new Map(store.host.getState().sessions.map((s) => [s.id, s])),
    [store, snap.revision],
  );
  const coordinators = useMemo(
    () => store.getActiveCoordinators(matterId),
    [store, snap.bindings, snap.revision, matterId],
  );

  const [tab, setTab] = useState<'new-session' | 'memory' | 'manage'>(initialTab);
  const [kind, setKind] = useState<'coordinator' | 'worker'>(() =>
    coordinators.length > 0 ? 'worker' : 'coordinator',
  );
  const [organizeOnly, setOrganizeOnly] = useState(false);
  const [supervisorId, setSupervisorId] = useState(() => {
    if (defaultSupervisorId && coordinators.some((c) => c.sessionId === defaultSupervisorId)) {
      return defaultSupervisorId;
    }
    return coordinators[0]?.sessionId ?? '';
  });
  const [goal, setGoal] = useState('');
  const [acceptance, setAcceptance] = useState('');

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, matterId]);

  // Apply defaultSupervisorId only when opening/switching matter context, never overwriting manual user picks.
  useEffect(() => {
    if (defaultSupervisorId && coordinators.some((c) => c.sessionId === defaultSupervisorId)) {
      setSupervisorId(defaultSupervisorId);
    } else {
      setSupervisorId((prev) =>
        coordinators.some((c) => c.sessionId === prev) ? prev : (coordinators[0]?.sessionId ?? ''),
      );
    }
  }, [matterId, defaultSupervisorId]);

  // Fall back only if the currently chosen supervisor is no longer an active coordinator.
  useEffect(() => {
    if (supervisorId && coordinators.some((c) => c.sessionId === supervisorId)) return;
    const fallback =
      (defaultSupervisorId && coordinators.some((c) => c.sessionId === defaultSupervisorId)
        ? defaultSupervisorId
        : coordinators[0]?.sessionId) ?? '';
    if (fallback !== supervisorId) setSupervisorId(fallback);
  }, [coordinators, defaultSupervisorId, supervisorId]);

  if (!matter) {
    return (
      <>
        <header className="mn-drawer-head">
          <h2>{isEn ? 'Matter not found' : '事项不存在'}</h2>
          <button
            type="button"
            className="mn-icon-btn"
            aria-label={isEn ? 'Close' : '关闭'}
            onClick={() => store.closeDrawer()}
          >
            <Icon name="close" size={15} />
          </button>
        </header>
        <div className="mn-drawer-body">
          <p className="mn-muted">
            {isEn ? 'This matter may have been removed.' : '该事项可能已被删除。'}
          </p>
        </div>
      </>
    );
  }

  const canStartWorker = organizeOnly || Boolean(supervisorId);

  function startNewSession() {
    if (kind === 'coordinator') {
      const payload: Creation = {
        matterId,
        role: 'coordinator',
        contextMode: 'collaborate',
      };
      store.closeDrawer();
      store.host.openNewSession({
        pluginData: { 'matters-next': payload },
        enableMcp: true,
        ...(sourceSessionId && { sourceSessionId }),
      });
      return;
    }
    if (organizeOnly) {
      const payload: Creation = {
        matterId,
        role: 'member',
        contextMode: 'organize',
      };
      store.closeDrawer();
      store.host.openNewSession({
        pluginData: { 'matters-next': payload },
        enableMcp: false,
        ...(sourceSessionId && { sourceSessionId }),
      });
      return;
    }
    if (!supervisorId) return;
    const payload: Record<string, unknown> = {
      matterId,
      role: 'member',
      contextMode: 'collaborate',
      supervisorSessionId: supervisorId,
      ...(goal.trim() && { goal: goal.trim() }),
      ...(acceptance.trim() && { acceptanceCriteria: acceptance.trim() }),
    };
    store.closeDrawer();
    store.host.openNewSession({
      pluginData: { 'matters-next': payload },
      enableMcp: true,
      ...(sourceSessionId && { sourceSessionId }),
    });
  }

  return (
    <>
      <header className="mn-drawer-head">
        <div className="mn-drawer-title-copy">
          <Icon name="folder" size={15} />
          <h2>{matter.title}</h2>
          {matter.status === 'archived' && (
            <span className="mn-chip is-muted">{isEn ? 'Archived' : '已归档'}</span>
          )}
        </div>
        <button
          type="button"
          className="mn-icon-btn"
          aria-label={isEn ? 'Close' : '关闭'}
          onClick={() => store.closeDrawer()}
        >
          <Icon name="close" size={15} />
        </button>
      </header>

      <div className="mn-drawer-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'new-session'}
          onClick={() => setTab('new-session')}
        >
          {isEn ? 'New chat' : '新建对话'}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'memory'}
          onClick={() => setTab('memory')}
        >
          {isEn ? 'Memory' : '共享记忆'}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'manage'}
          onClick={() => setTab('manage')}
        >
          {isEn ? 'Manage' : '管理'}
        </button>
      </div>

      {tab === 'new-session' && (
        <div className="mn-drawer-body" data-testid="mn-new-session-panel">
          <p className="mn-muted">
            {isEn
              ? `Choose how this conversation joins "${matter.title}".`
              : `选择这条新对话加入「${matter.title}」的方式：`}
          </p>

          <div className="mn-choice-grid" role="radiogroup" aria-label={isEn ? 'Mode' : '新建模式'}>
            <button
              type="button"
              role="radio"
              aria-checked={kind === 'coordinator'}
              className={'mn-choice-card' + (kind === 'coordinator' ? ' is-selected' : '')}
              data-testid="mn-choice-coordinator"
              onClick={() => setKind('coordinator')}
            >
              <strong>{isEn ? 'New lead' : '开新主控'}</strong>
              <small>
                {isEn
                  ? 'Start a parallel lead for an independent goal with shared memory.'
                  : '作为本事项的新并列主控开始独立需求，共享项目记忆并负责验收。'}
              </small>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={kind === 'worker'}
              className={'mn-choice-card' + (kind === 'worker' ? ' is-selected' : '')}
              data-testid="mn-choice-worker"
              onClick={() => setKind('worker')}
            >
              <strong>{isEn ? 'New execution chat' : '开干活对话'}</strong>
              <small>
                {isEn
                  ? 'Work directly and hand off results automatically to a lead for review.'
                  : '直接干活并在完成后自动交主控验收，或切为仅归类收纳。'}
              </small>
            </button>
          </div>

          {kind === 'worker' && (
            <div className="mn-subcard">
              <label className="mn-checkbox-row">
                <input
                  type="checkbox"
                  data-testid="mn-organize-only-toggle"
                  checked={organizeOnly}
                  onChange={(e) => setOrganizeOnly(e.target.checked)}
                />
                <span>{isEn ? 'File only (no delegation)' : '暂不托管（仅归类）'}</span>
              </label>

              {!organizeOnly && (
                <>
                  {coordinators.length > 0 ? (
                    <>
                      <label className="mn-field">
                        <span>{isEn ? 'Supervised by' : '交由哪位主控验收'}</span>
                        <PierSelect
                          ariaLabel={isEn ? 'Supervised by' : '交由哪位主控验收'}
                          title={isEn ? 'Supervised by' : '选择验收主控'}
                          testId="mn-supervisor-select"
                          locale={isEn ? 'en' : 'zh'}
                          value={supervisorId}
                          options={coordinators.map((coord) => {
                            const session = sessionsById.get(coord.sessionId);
                            return {
                              value: coord.sessionId,
                              label: session?.title || coord.summary || coord.sessionId,
                            };
                          })}
                          onChange={setSupervisorId}
                        />
                      </label>
                      <label className="mn-field">
                        <span>
                          {isEn ? 'Task goal (optional)' : '交付目标（可选，留空自动摘取首句）'}
                        </span>
                        <input
                          type="text"
                          data-testid="mn-worker-goal"
                          value={goal}
                          placeholder={
                            isEn
                              ? 'Leave blank to extract from first message'
                              : '留空则自动取对话框首句作为目标，且可随时编辑'
                          }
                          onChange={(e) => setGoal(e.target.value)}
                        />
                      </label>
                      <label className="mn-field">
                        <span>{isEn ? 'Acceptance notes (optional)' : '验收要点（可选）'}</span>
                        <input
                          type="text"
                          data-testid="mn-worker-acceptance"
                          value={acceptance}
                          placeholder={isEn ? 'Optional verification criteria' : '可选验证标准'}
                          onChange={(e) => setAcceptance(e.target.value)}
                        />
                      </label>
                    </>
                  ) : (
                    <p className="mn-muted" data-testid="mn-no-coordinator-hint">
                      {isEn
                        ? 'No active lead in this matter yet. Start a new lead first or check "File only".'
                        : '该事项暂无活跃主控，可先选「开新主控」或勾选「暂不托管（仅归类）」。'}
                    </p>
                  )}
                </>
              )}
            </div>
          )}

          <div className="mn-drawer-actions">
            <button type="button" className="mn-btn" onClick={() => store.closeDrawer()}>
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="button"
              className="mn-btn is-primary"
              data-testid="mn-start-session-btn"
              disabled={kind === 'worker' && !canStartWorker}
              onClick={startNewSession}
            >
              {isEn ? 'Continue in composer' : '进入对话框发起'}
            </button>
          </div>
        </div>
      )}

      {tab === 'memory' && <MatterMemoryTab store={store} matterId={matterId} isEn={isEn} />}
      {tab === 'manage' && <MatterManageTab store={store} matter={matter} isEn={isEn} />}
    </>
  );
}
