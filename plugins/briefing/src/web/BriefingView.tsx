import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import type { BriefingConfigPatch } from '../model.ts';
import { BriefingCard } from './BriefingCard.tsx';
import { BriefingMemoryModal } from './BriefingMemoryModal.tsx';
import { BriefingSettingsModal } from './BriefingSettingsModal.tsx';
import { CoordinatorBar } from './CoordinatorBar.tsx';
import {
  makeRequestId,
  pick,
  priorityMeta,
  type BriefingAuditRecord,
  type BriefingItem,
  type BriefingMemoryEntry,
  type BriefingPriority,
  type BriefingStatusSnapshot,
  type ViewGroupMode,
} from './types.ts';

export interface BriefingViewProps {
  client: PierSidePaneClient;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  sessions: readonly Session[];
  runtimes: readonly RuntimeSource[];
  catalogRevision?: number;
  onSelectSession(sessionId: string): void;
  onOpenSidePaneTab(tabId: string): void;
  onBadgeCountChange(count: number): void;
}

const ACTIONABLE_PRIORITIES: readonly BriefingPriority[] = ['urgent', 'failed', 'review'];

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
  catalogRevision,
  onSelectSession,
  onOpenSidePaneTab,
  onBadgeCountChange,
}: BriefingViewProps) {
  const isEn = locale === 'en';
  const isMobile = useIsMobileWidth();

  const [status, setStatus] = useState<BriefingStatusSnapshot | null>(null);
  const [items, setItems] = useState<BriefingItem[]>([]);
  const [memories, setMemories] = useState<BriefingMemoryEntry[]>([]);
  const [audits, setAudits] = useState<BriefingAuditRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<ViewGroupMode>('priority');
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [digestExpanded, setDigestExpanded] = useState(false);

  const [digesting, setDigesting] = useState(false);
  const [sendingChat, setSendingChat] = useState(false);
  const [chatFeedback, setChatFeedback] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [mobileReplyItem, setMobileReplyItem] = useState<BriefingItem | null>(null);
  const [mobileReplyText, setMobileReplyText] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [nextStatus, nextItems, nextMemories, nextAudits] = await Promise.all([
        client.request<BriefingStatusSnapshot>('/api/plugins/briefing/status'),
        client.request<{ items: BriefingItem[] }>(
          '/api/plugins/briefing/items?status=open,snoozed&limit=150',
        ),
        client.request<{ memories: BriefingMemoryEntry[] }>('/api/plugins/briefing/memories'),
        client.request<{ audits: BriefingAuditRecord[] }>('/api/plugins/briefing/audits?limit=30'),
      ]);
      setStatus(nextStatus);
      setItems(nextItems.items);
      setMemories(nextMemories.memories);
      setAudits(nextAudits.audits);
      setLoadError(null);
      onBadgeCountChange(nextStatus.counts.actionable);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, onBadgeCountChange]);

  useEffect(() => {
    void refresh();
  }, [refresh, catalogRevision]);

  const visibleItems = useMemo(
    () => items.filter((item) => (showSnoozed ? true : item.status === 'open')),
    [items, showSnoozed],
  );

  const actionableItems = useMemo(
    () => visibleItems.filter((item) => item.priority !== 'digest'),
    [visibleItems],
  );
  const digestItems = useMemo(
    () => visibleItems.filter((item) => item.priority === 'digest'),
    [visibleItems],
  );

  const groupedByGroup = useMemo(() => {
    const map = new Map<string, { label: string; items: BriefingItem[] }>();
    for (const item of actionableItems) {
      const key = item.groupId || '__standalone__';
      const label = item.groupTitle || pick(isEn, '独立会话', 'Standalone Sessions');
      const bucket = map.get(key) ?? { label, items: [] };
      bucket.items.push(item);
      map.set(key, bucket);
    }
    return [...map.entries()];
  }, [actionableItems, isEn]);

  const handleTriggerDigest = async () => {
    setDigesting(true);
    try {
      await client.request('/api/plugins/briefing/digest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force: true }),
      });
      await refresh();
    } finally {
      setDigesting(false);
    }
  };

  const handleToggleDeterministic = async (next: boolean) => {
    await client.request('/api/plugins/briefing/config', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deterministicOnly: next }),
    });
    await refresh();
  };

  const handleSendChat = async (text: string): Promise<boolean> => {
    setSendingChat(true);
    setChatFeedback(null);
    try {
      await client.request('/api/plugins/briefing/coordinator/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, requestId: makeRequestId() }),
      });
      setChatFeedback(pick(isEn, '已将批示派发给全局总控。', 'Dispatched to Global Coordinator.'));
      await refresh();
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

  const handleSaveConfig = async (patch: BriefingConfigPatch) => {
    await client.request('/api/plugins/briefing/config', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    await refresh();
  };

  const handleCreateCoordinator = async (input: { agent: string; cwd: string }) => {
    await client.request('/api/plugins/briefing/coordinator/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    await refresh();
  };

  const handleUpsertMemory = async (key: string, title: string, content: string) => {
    await client.request(`/api/plugins/briefing/memories/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, content }),
    });
    await refresh();
  };

  const handleDeleteMemory = async (key: string) => {
    await client.request(`/api/plugins/briefing/memories/${encodeURIComponent(key)}`, {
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

  const renderCard = (item: BriefingItem) => (
    <BriefingCard
      key={item.id}
      item={item}
      isEn={isEn}
      isMobile={isMobile}
      busy={busyItemId === item.id}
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
  );

  return (
    <div className="pier-briefing-root" data-theme={theme} data-testid="briefing-view-root">
      <div className="pier-briefing-container">
        <CoordinatorBar
          status={status}
          isEn={isEn}
          digesting={digesting}
          sendingChat={sendingChat}
          chatFeedback={chatFeedback}
          onTriggerDigest={() => void handleTriggerDigest()}
          onToggleDeterministicOnly={(next) => void handleToggleDeterministic(next)}
          onOpenMemory={() => setMemoryOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
          onSendChat={handleSendChat}
          onSelectSession={onSelectSession}
        />

        <div className="pier-briefing-toolbar">
          <div
            className="pier-briefing-segmented"
            role="tablist"
            aria-label={pick(isEn, '分组视角', 'Group view')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'priority'}
              className={`pier-briefing-seg-btn${viewMode === 'priority' ? ' is-active' : ''}`}
              data-testid="briefing-view-priority"
              onClick={() => setViewMode('priority')}
            >
              {pick(isEn, '按优先级', 'By Priority')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'group'}
              className={`pier-briefing-seg-btn${viewMode === 'group' ? ' is-active' : ''}`}
              data-testid="briefing-view-group"
              onClick={() => setViewMode('group')}
            >
              {pick(isEn, '按所属事项/分组', 'By Group')}
            </button>
          </div>

          <div className="pier-briefing-toolbar-right">
            <label className="pier-briefing-check is-compact">
              <input
                type="checkbox"
                checked={showSnoozed}
                onChange={(e) => setShowSnoozed(e.target.checked)}
              />
              <span>
                {pick(
                  isEn,
                  `显示已暂缓 (${status?.counts.snoozed ?? 0})`,
                  `Show snoozed (${status?.counts.snoozed ?? 0})`,
                )}
              </span>
            </label>
            <button
              type="button"
              className="pier-briefing-btn is-ghost"
              onClick={() => void refresh()}
            >
              {pick(isEn, '刷新', 'Refresh')}
            </button>
          </div>
        </div>

        {loadError && (
          <div className="pier-briefing-error-banner" role="alert">
            <p>{loadError}</p>
          </div>
        )}

        {loading ? (
          <div className="pier-briefing-empty">{pick(isEn, '加载中…', 'Loading…')}</div>
        ) : actionableItems.length === 0 ? (
          <div className="pier-briefing-empty" data-testid="briefing-empty-state">
            <h2>
              {pick(isEn, '当前没有需要你拍板的条目', 'All clear — nothing needs your action')}
            </h2>
            <p>
              {pick(
                isEn,
                '确定性事件底座正在 0 Token 实时值守。遇到审批、问答、失败或升级时将立即上屏。',
                'Deterministic event collector is watching at 0 tokens. Approvals, questions, failures, and escalations appear here immediately.',
              )}
            </p>
          </div>
        ) : viewMode === 'priority' ? (
          <div className="pier-briefing-sections">
            {ACTIONABLE_PRIORITIES.map((priority) => {
              const bucket = actionableItems.filter((item) => item.priority === priority);
              if (bucket.length === 0) return null;
              const meta = priorityMeta(priority, isEn);
              return (
                <section
                  key={priority}
                  className="pier-briefing-section"
                  data-testid={`briefing-section-${priority}`}
                >
                  <header className="pier-briefing-section-head">
                    <h2>
                      <span aria-hidden="true">{meta.badge}</span> {meta.label}
                    </h2>
                    <span className="pier-briefing-section-count">{bucket.length}</span>
                  </header>
                  <div className="pier-briefing-card-list">{bucket.map(renderCard)}</div>
                </section>
              );
            })}
          </div>
        ) : (
          <div className="pier-briefing-sections">
            {groupedByGroup.map(([groupKey, bucket]) => (
              <section
                key={groupKey}
                className="pier-briefing-section"
                data-testid={`briefing-group-${groupKey}`}
              >
                <header className="pier-briefing-section-head">
                  <h2>{bucket.label}</h2>
                  <span className="pier-briefing-section-count">{bucket.items.length}</span>
                </header>
                <div className="pier-briefing-card-list">{bucket.items.map(renderCard)}</div>
              </section>
            ))}
          </div>
        )}

        {digestItems.length > 0 && (
          <section className="pier-briefing-digest-fold" data-testid="briefing-digest-fold">
            <button
              type="button"
              className="pier-briefing-fold-trigger"
              aria-expanded={digestExpanded}
              onClick={() => setDigestExpanded((v) => !v)}
            >
              <span>
                📋 {pick(isEn, '进展简报（折叠区，不占红点）', 'Progress Digest (No Red Badge)')} ·{' '}
                {digestItems.length}
              </span>
              <span>{digestExpanded ? '▾' : '▸'}</span>
            </button>
            {digestExpanded && (
              <div className="pier-briefing-card-list">{digestItems.map(renderCard)}</div>
            )}
          </section>
        )}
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
                '输入回复并直接发往原会话，自动划掉此卡片…',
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

      <BriefingSettingsModal
        open={settingsOpen}
        isEn={isEn}
        theme={theme}
        config={status?.config ?? null}
        defaultPromptTemplate={status?.defaultPromptTemplate ?? ''}
        sessions={sessions}
        runtimes={runtimes}
        onClose={() => setSettingsOpen(false)}
        onSaveConfig={handleSaveConfig}
        onCreateCoordinator={handleCreateCoordinator}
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
