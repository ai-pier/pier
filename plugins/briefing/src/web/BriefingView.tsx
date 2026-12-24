import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import { BriefingItemList } from './BriefingItemList.tsx';
import { BriefingMemoryModal } from './BriefingMemoryModal.tsx';
import { CoordinatorBar } from './CoordinatorBar.tsx';
import { CoordinatorEditorModal } from './CoordinatorEditorModal.tsx';
import { CoordinatorInstanceBar } from './CoordinatorInstanceBar.tsx';
import { OverviewQuickCoordinatorCard } from './OverviewQuickCoordinatorCard.tsx';
import {
  makeRequestId,
  pick,
  resolveQuickCreateTarget,
  type BriefingAuditRecord,
  type BriefingCoordinator,
  type BriefingCoordinatorCreateInput,
  type BriefingCoordinatorPatch,
  type BriefingDeviceInfo,
  type BriefingItem,
  type BriefingMemoryEntry,
  type BriefingStatusSnapshot,
} from './types.ts';

export interface BriefingViewProps {
  client: PierSidePaneClient;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  sessions: readonly Session[];
  runtimes: readonly RuntimeSource[];
  devices?: readonly BriefingDeviceInfo[];
  principalRole?: 'admin' | 'user';
  catalogRevision?: number;
  onSelectSession(sessionId: string): void;
  onOpenSidePaneTab(tabId: string): void;
  onBadgeCountChange(count: number): void;
  onStatusChange?(status: BriefingStatusSnapshot): void;
}

function useIsMobileWidth(): boolean {
  const [mobile, setMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 760 : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 760px)');
    const update = () => setMobile(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return mobile;
}

export function BriefingView({
  client,
  locale,
  theme,
  sessions,
  runtimes,
  devices,
  principalRole,
  catalogRevision,
  onSelectSession,
  onOpenSidePaneTab,
  onBadgeCountChange,
  onStatusChange,
}: BriefingViewProps) {
  const isEn = locale === 'en';
  const isMobile = useIsMobileWidth();

  const [status, setStatus] = useState<BriefingStatusSnapshot | null>(null);
  const [selectedCoordId, setSelectedCoordId] = useState<string | null>(null);
  const selectedCoordIdRef = useRef<string | null>(null);
  const initializedSelection = useRef(false);
  const refreshSeqRef = useRef(0);

  const selectCoord = useCallback((nextId: string | null) => {
    selectedCoordIdRef.current = nextId;
    setSelectedCoordId(nextId);
  }, []);

  const [items, setItems] = useState<BriefingItem[]>([]);
  const [memories, setMemories] = useState<BriefingMemoryEntry[]>([]);
  const [audits, setAudits] = useState<BriefingAuditRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [digesting, setDigesting] = useState(false);
  const [sendingChat, setSendingChat] = useState(false);
  const [chatFeedback, setChatFeedback] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);

  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [mobileReplyItem, setMobileReplyItem] = useState<BriefingItem | null>(null);
  const [mobileReplyText, setMobileReplyText] = useState('');
  const [remoteRuntimesState, setRemoteRuntimesState] = useState<{
    deviceId: string;
    runtimes: readonly RuntimeSource[];
  } | null>(null);

  const createTarget = useMemo(
    () => resolveQuickCreateTarget({ sessions, devices, principalRole, isEn }),
    [sessions, devices, principalRole, isEn],
  );
  const targetDeviceId = createTarget.canCreate ? createTarget.deviceId : undefined;

  useEffect(() => {
    if (!targetDeviceId) {
      setRemoteRuntimesState(null);
      return;
    }
    let cancelled = false;
    void client
      .request<RuntimeSource[]>(`/api/runtimes?deviceId=${encodeURIComponent(targetDeviceId)}`)
      .then((list) => {
        if (!cancelled) {
          setRemoteRuntimesState({
            deviceId: targetDeviceId,
            runtimes: Array.isArray(list) ? list : [],
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRemoteRuntimesState({ deviceId: targetDeviceId, runtimes: [] });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, targetDeviceId, catalogRevision]);

  const targetRuntimes = useMemo<readonly RuntimeSource[]>(() => {
    if (!targetDeviceId) return runtimes;
    return remoteRuntimesState?.deviceId === targetDeviceId ? remoteRuntimesState.runtimes : [];
  }, [targetDeviceId, runtimes, remoteRuntimesState]);

  const refresh = useCallback(
    async (explicitCoordId?: string | null) => {
      const seq = ++refreshSeqRef.current;
      setRefreshing(true);
      try {
        const nextStatus = await client.request<BriefingStatusSnapshot>(
          '/api/plugins/briefing/status',
        );
        if (seq !== refreshSeqRef.current) return;
        let activeId = explicitCoordId !== undefined ? explicitCoordId : selectedCoordIdRef.current;
        if (!initializedSelection.current && explicitCoordId === undefined) {
          initializedSelection.current = true;
          activeId = nextStatus.activeCoordinatorId ?? null;
        }
        if (activeId && !nextStatus.coordinators.some((c) => c.id === activeId)) {
          activeId = nextStatus.coordinators[0]?.id ?? null;
        }
        if (activeId !== selectedCoordIdRef.current) selectCoord(activeId);

        const itemsUrl = activeId
          ? `/api/plugins/briefing/items?status=open,snoozed&limit=150&coordinatorId=${encodeURIComponent(activeId)}`
          : '/api/plugins/briefing/items?status=open,snoozed&limit=150';
        const [nextItems, nextMemories, nextAudits] = await Promise.all([
          client.request<{ items: BriefingItem[] }>(itemsUrl),
          activeId
            ? client.request<{ memories: BriefingMemoryEntry[] }>(
                `/api/plugins/briefing/memories?coordinatorId=${encodeURIComponent(activeId)}`,
              )
            : Promise.resolve({ memories: [] }),
          activeId
            ? client.request<{ audits: BriefingAuditRecord[] }>(
                `/api/plugins/briefing/audits?limit=30&coordinatorId=${encodeURIComponent(activeId)}`,
              )
            : Promise.resolve({ audits: [] }),
        ]);
        if (seq !== refreshSeqRef.current) return;

        setStatus(nextStatus);
        setItems(nextItems.items);
        setMemories(nextMemories.memories);
        setAudits(nextAudits.audits);
        setLoadError(null);
        onBadgeCountChange(nextStatus.counts.actionable);
        onStatusChange?.(nextStatus);
      } catch (err) {
        if (seq !== refreshSeqRef.current) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === refreshSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [client, onBadgeCountChange, onStatusChange, selectCoord],
  );

  useEffect(() => {
    void refresh();
  }, [refresh, catalogRevision]);

  const activeCoordinator = useMemo(
    () => status?.coordinators.find((c) => c.id === selectedCoordId) ?? null,
    [status, selectedCoordId],
  );

  const handleSelectTab = (coordId: string | null) => {
    setChatFeedback(null);
    selectCoord(coordId);
    void refresh(coordId);
  };

  const handleCreateCoordinator = async (input: BriefingCoordinatorCreateInput) => {
    const res = await client.request<{ coordinator: BriefingCoordinator }>(
      '/api/plugins/briefing/coordinators',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    selectCoord(res.coordinator.id);
    await refresh(res.coordinator.id);
  };

  const handleUpdateCoordinator = async (id: string, patch: BriefingCoordinatorPatch) => {
    await client.request(`/api/plugins/briefing/coordinators/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    await refresh(id);
  };

  const handleDeleteCoordinator = async (id: string) => {
    await client.request(`/api/plugins/briefing/coordinators/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    selectCoord(null);
    await refresh(null);
  };

  const handleCreateSession = async (input: {
    coordinatorId?: string;
    agent: string;
    cwd?: string;
    deviceId?: string;
  }) => {
    const res = await client.request<{ coordinator: BriefingCoordinator }>(
      '/api/plugins/briefing/coordinator/create',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    selectCoord(res.coordinator.id);
    await refresh(res.coordinator.id);
  };

  const handleQuickBindSession = async (sessionId: string) => {
    await handleCreateCoordinator({
      name: pick(isEn, '全局总控', 'Global Coordinator'),
      scope: { kind: 'all' },
      enabled: true,
      coordinatorSessionId: sessionId,
      deterministicOnly: false,
      setAsDefault: true,
    });
  };

  const handleTriggerDigest = async () => {
    if (!activeCoordinator) return;
    setDigesting(true);
    try {
      await client.request('/api/plugins/briefing/digest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ coordinatorId: activeCoordinator.id, force: true }),
      });
      await refresh(activeCoordinator.id);
    } finally {
      setDigesting(false);
    }
  };

  const handleSendChat = async (text: string): Promise<boolean> => {
    if (!activeCoordinator) return false;
    setSendingChat(true);
    setChatFeedback(null);
    try {
      await client.request('/api/plugins/briefing/coordinator/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          coordinatorId: activeCoordinator.id,
          text,
          requestId: makeRequestId(),
        }),
      });
      setChatFeedback(pick(isEn, '已发往总控会话处理。', 'Sent to coordinator session.'));
      await refresh(activeCoordinator.id);
      return true;
    } catch (err) {
      setChatFeedback(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSendingChat(false);
    }
  };

  const handleReplyItem = async (item: BriefingItem, text: string) => {
    setBusyItemId(item.id);
    try {
      await client.request(`/api/plugins/briefing/items/${encodeURIComponent(item.id)}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, requestId: makeRequestId() }),
      });
      await refresh();
    } finally {
      setBusyItemId(null);
    }
  };

  const handleSnoozeItem = async (item: BriefingItem, minutes: number) => {
    setBusyItemId(item.id);
    try {
      await client.request(`/api/plugins/briefing/items/${encodeURIComponent(item.id)}/snooze`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minutes }),
      });
      await refresh();
    } finally {
      setBusyItemId(null);
    }
  };

  const handleDismissItem = async (item: BriefingItem) => {
    setBusyItemId(item.id);
    try {
      await client.request(`/api/plugins/briefing/items/${encodeURIComponent(item.id)}/dismiss`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      await refresh();
    } finally {
      setBusyItemId(null);
    }
  };

  const handleUpsertMemory = async (key: string, title: string, content: string) => {
    await client.request(`/api/plugins/briefing/memories/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...(activeCoordinator && { coordinatorId: activeCoordinator.id }),
        title,
        content,
      }),
    });
    await refresh();
  };

  const handleDeleteMemory = async (key: string) => {
    const qs = activeCoordinator
      ? `?coordinatorId=${encodeURIComponent(activeCoordinator.id)}`
      : '';
    await client.request(`/api/plugins/briefing/memories/${encodeURIComponent(key)}${qs}`, {
      method: 'DELETE',
    });
    await refresh();
  };

  const handlePreviewSession = (sessionId: string) => {
    onSelectSession(sessionId);
    onOpenSidePaneTab('preview');
  };

  const handleMobileReplySubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!mobileReplyItem || !mobileReplyText.trim()) return;
    const target = mobileReplyItem;
    const text = mobileReplyText.trim();
    setMobileReplyItem(null);
    setMobileReplyText('');
    await handleReplyItem(target, text);
  };

  const coordinators = status?.coordinators ?? [];
  const allActionable = status?.counts.actionable ?? 0;
  const currentSnoozedCount = activeCoordinator
    ? activeCoordinator.counts.snoozed
    : (status?.counts.snoozed ?? 0);

  return (
    <div className="pier-briefing-root" data-testid="briefing-view-root">
      <div className="pier-briefing-container">
        <CoordinatorInstanceBar
          coordinators={coordinators}
          selectedCoordinatorId={selectedCoordId}
          totalCounts={status?.counts}
          availableGroups={status?.availableGroups ?? []}
          isEn={isEn}
          onSelectDeterministic={() => handleSelectTab(null)}
          onSelectCoordinator={(id) => handleSelectTab(id)}
          onCreateCoordinator={() => setEditorMode('create')}
        />

        {activeCoordinator ? (
          <CoordinatorBar
            coordinator={activeCoordinator}
            availableGroups={status?.availableGroups ?? []}
            runtimes={targetRuntimes}
            createTarget={createTarget}
            isEn={isEn}
            digesting={digesting}
            sendingChat={sendingChat}
            chatFeedback={chatFeedback}
            onTriggerDigest={() => void handleTriggerDigest()}
            onToggleEnabled={(next) =>
              void handleUpdateCoordinator(activeCoordinator.id, { enabled: next })
            }
            onToggleDeterministicOnly={(next) =>
              void handleUpdateCoordinator(activeCoordinator.id, { deterministicOnly: next })
            }
            onOpenMemory={() => setMemoryOpen(true)}
            onOpenSettings={() => setEditorMode('edit')}
            onCreateSession={handleCreateSession}
            onDeleteCoordinator={() => handleDeleteCoordinator(activeCoordinator.id)}
            onSendChat={handleSendChat}
            onSelectSession={onSelectSession}
          />
        ) : (
          <header className="pier-briefing-hero" data-testid="briefing-deterministic-header">
            <div className="pier-briefing-hero-left">
              <h1 className="pier-briefing-title">{pick(isEn, '总览', 'Overview')}</h1>
              {status && (
                <span
                  className={`pier-briefing-hero-pill${allActionable > 0 ? ' is-pending' : ' is-clear'}`}
                  data-testid="briefing-actionable-count"
                >
                  <span className="pier-briefing-status-dot" aria-hidden="true" />
                  {allActionable > 0
                    ? pick(isEn, `${allActionable} 项待处理`, `${allActionable} pending`)
                    : pick(isEn, '已清空', 'All clear')}
                </span>
              )}
            </div>
            <button
              type="button"
              className="pier-briefing-btn is-ghost is-sm"
              disabled={refreshing}
              onClick={() => void refresh()}
              aria-label={pick(isEn, '刷新', 'Refresh')}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
              <span>{pick(isEn, '刷新', 'Refresh')}</span>
            </button>
          </header>
        )}

        {!loading && coordinators.length === 0 && (
          <OverviewQuickCoordinatorCard
            isEn={isEn}
            theme={theme}
            compact={allActionable > 0}
            runtimes={targetRuntimes}
            sessions={sessions}
            createTarget={createTarget}
            onQuickCreateWithRuntime={(input) => handleCreateSession(input)}
            onQuickBindSession={handleQuickBindSession}
            onOpenCustomModal={() => setEditorMode('create')}
          />
        )}

        <BriefingItemList
          items={items}
          loading={loading}
          loadError={loadError}
          snoozedCount={currentSnoozedCount}
          isEn={isEn}
          isMobile={isMobile}
          busyItemId={busyItemId}
          onRefresh={() => void refresh()}
          onReply={handleReplyItem}
          onOpenMobileReply={(target) => {
            setMobileReplyItem(target);
            setMobileReplyText('');
          }}
          onSnooze={handleSnoozeItem}
          onDismiss={handleDismissItem}
          onSelectSession={onSelectSession}
          onPreviewSession={handlePreviewSession}
        />
      </div>

      {mobileReplyItem && (
        <div
          className="pier-briefing-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          data-testid="briefing-mobile-reply-sheet"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileReplyItem(null);
          }}
        >
          <form className="pier-briefing-sheet" onSubmit={handleMobileReplySubmit}>
            <div className="pier-briefing-sheet-head">
              <h3>{mobileReplyItem.title}</h3>
              <button
                type="button"
                className="pier-briefing-btn is-ghost"
                onClick={() => setMobileReplyItem(null)}
              >
                ✕
              </button>
            </div>
            <textarea
              className="pier-briefing-textarea"
              data-testid="briefing-mobile-reply-input"
              rows={3}
              value={mobileReplyText}
              onChange={(e) => setMobileReplyText(e.target.value)}
              placeholder={pick(
                isEn,
                '输入回复并直接发往原会话，自动消单…',
                'Reply directly to the session and auto-resolve…',
              )}
            />
            <button
              type="submit"
              className="pier-briefing-btn is-primary is-full"
              data-testid="briefing-mobile-reply-send"
              disabled={!mobileReplyText.trim()}
            >
              {pick(isEn, '发送并消单', 'Send & Resolve')}
            </button>
          </form>
        </div>
      )}

      <CoordinatorEditorModal
        open={editorMode !== null}
        mode={editorMode ?? 'create'}
        isEn={isEn}
        theme={theme}
        coordinator={editorMode === 'edit' ? activeCoordinator : null}
        defaultPromptTemplate={status?.defaultPromptTemplate ?? ''}
        availableGroups={status?.availableGroups ?? []}
        sessions={sessions}
        runtimes={runtimes}
        onClose={() => setEditorMode(null)}
        onCreate={handleCreateCoordinator}
        onUpdate={handleUpdateCoordinator}
        onCreateSession={handleCreateSession}
      />

      <BriefingMemoryModal
        open={memoryOpen}
        isEn={isEn}
        memories={memories}
        audits={audits}
        onClose={() => setMemoryOpen(false)}
        onUpsertMemory={handleUpsertMemory}
        onDeleteMemory={handleDeleteMemory}
        onSelectSession={onSelectSession}
      />
    </div>
  );
}
