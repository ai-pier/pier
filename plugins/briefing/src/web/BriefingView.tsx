import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierSidePaneClient, PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  buildBriefingStateSummary,
  getHomeAssistPresets,
  type BriefingAssistPreset,
} from './briefing-assist-presets.ts';
import { BriefingCommandBar } from './BriefingCommandBar.tsx';
import { BriefingConfigDrawer } from './BriefingConfigDrawer.tsx';
import { CoordinatorEditorModal } from './CoordinatorEditorModal.tsx';
import { InboxCard } from './InboxCard.tsx';
import { InboxTeachModal } from './InboxTeachModal.tsx';
import { InboxTopBar } from './InboxTopBar.tsx';
import { InboxUnboundBanner } from './InboxUnboundBanner.tsx';
import { useBriefingInbox } from './useBriefingInbox.ts';
import {
  pick,
  resolveQuickCreateTarget,
  type BriefingDeviceInfo,
  type BriefingItem,
  type BriefingStatusSnapshot,
  type InboxTab,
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
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onOpenNewSession?: PierWebPluginHost['openNewSession'];
  onEvent?: PierWebPluginHost['onEvent'];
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
  onBadgeCountChange,
  onStatusChange,
  onAssist,
  onOpenNewSession,
  onEvent,
}: BriefingViewProps) {
  const isEn = locale === 'en';
  const isMobile = useIsMobileWidth();

  const [activeTab, setActiveTab] = useState<InboxTab>('pending');
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [assistOpen, setAssistOpen] = useState(false);
  const [teachItem, setTeachItem] = useState<BriefingItem | null>(null);
  const auxiliaryOpen = configOpen || assistOpen || teachItem !== null;

  const inbox = useBriefingInbox({
    client,
    isEn,
    activeTab,
    auxiliaryOpen,
    catalogRevision,
    onEvent,
    onBadgeCountChange,
    onStatusChange,
  });
  const [mobileReplyItem, setMobileReplyItem] = useState<BriefingItem | null>(null);
  const [mobileReplyDrafts, setMobileReplyDrafts] = useState<Record<string, string>>({});
  const mobileReplyDraftsRef = useRef<Record<string, string>>({});
  const [mobileSendingById, setMobileSendingById] = useState<Record<string, boolean>>({});
  const [mobileErrorById, setMobileErrorById] = useState<Record<string, string>>({});
  const [remoteRuntimesState, setRemoteRuntimesState] = useState<{
    deviceId: string;
    runtimes: readonly RuntimeSource[];
  } | null>(null);

  const createTarget = useMemo(
    () => resolveQuickCreateTarget({ sessions, devices, principalRole, isEn }),
    [sessions, devices, principalRole, isEn],
  );
  const targetDeviceId = createTarget.canCreate ? createTarget.deviceId : undefined;

  const showUnboundBanner = !inbox.loading && !inbox.activeCoordinator?.coordinatorSessionId;
  const needsRemoteRuntimes = Boolean(targetDeviceId) && (showUnboundBanner || editorMode !== null);

  useEffect(() => {
    if (!targetDeviceId) {
      setRemoteRuntimesState(null);
      return;
    }
    if (!needsRemoteRuntimes) return;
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
      .catch((err) => {
        console.warn(
          `[pier.briefing] Failed to load runtimes for device=${targetDeviceId}:`,
          err instanceof Error ? err.message : String(err),
        );
        if (!cancelled) setRemoteRuntimesState({ deviceId: targetDeviceId, runtimes: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [client, targetDeviceId, needsRemoteRuntimes]);

  const targetRuntimes = useMemo<readonly RuntimeSource[]>(() => {
    if (!targetDeviceId) return runtimes;
    return remoteRuntimesState?.deviceId === targetDeviceId ? remoteRuntimesState.runtimes : [];
  }, [targetDeviceId, runtimes, remoteRuntimesState]);

  const derivedDevices = useMemo<readonly BriefingDeviceInfo[]>(() => {
    if (devices && devices.length > 0) return devices;
    const map = new Map<string, BriefingDeviceInfo>();
    for (const s of sessions) {
      const id = s.device?.id?.trim();
      if (!id || map.has(id)) continue;
      map.set(id, { id, name: s.device?.name || id, online: s.device?.online !== false });
    }
    return [...map.values()];
  }, [devices, sessions]);

  const visibleItems = useMemo(() => {
    if (activeTab === 'pending') {
      const list = inbox.items.filter(
        (i) => i.status === 'open' && (i.bucket === 'action_needed' || i.bucket === 'review'),
      );
      return [...list].sort((a, b) => {
        const aUrgent = a.bucket === 'action_needed' ? 0 : 1;
        const bUrgent = b.bucket === 'action_needed' ? 0 : 1;
        return aUrgent - bUrgent;
      });
    }
    if (activeTab === 'filtered') {
      return inbox.items.filter(
        (i) =>
          (i.bucket === 'filtered' && i.status === 'open') ||
          (i.bucket === 'auto_handled' && i.status !== 'snoozed'),
      );
    }
    return inbox.items.filter((i) => i.status === 'resolved' || i.status === 'dismissed');
  }, [inbox.items, activeTab]);

  const tabCounts = useMemo(() => {
    const counts = inbox.activeCoordinator?.counts ?? inbox.status?.counts;
    if (counts) {
      return {
        pending: counts.actionNeeded + counts.review,
        review: counts.review,
        filtered: counts.filtered + counts.autoHandled,
        done: counts.done,
      };
    }
    return { pending: 0, review: 0, filtered: 0, done: 0 };
  }, [inbox.activeCoordinator, inbox.status]);

  const currentMobileReplyText = mobileReplyItem
    ? (mobileReplyDrafts[mobileReplyItem.id] ?? '')
    : '';
  const currentMobileSending = mobileReplyItem
    ? Boolean(mobileSendingById[mobileReplyItem.id])
    : false;
  const currentMobileError = mobileReplyItem ? (mobileErrorById[mobileReplyItem.id] ?? null) : null;

  const updateMobileReplyDraft = (itemId: string, text: string) => {
    const nextMap = { ...mobileReplyDraftsRef.current };
    if (text === '') {
      if (!(itemId in nextMap)) return;
      delete nextMap[itemId];
    } else {
      nextMap[itemId] = text;
    }
    mobileReplyDraftsRef.current = nextMap;
    setMobileReplyDrafts(nextMap);
  };

  const handleMobileReplySubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!mobileReplyItem) return;
    const target = mobileReplyItem;
    if (mobileSendingById[target.id]) return;
    const submittedDraft = mobileReplyDraftsRef.current[target.id] ?? '';
    const text = submittedDraft.trim();
    if (!text) return;
    setMobileSendingById((prev) => ({ ...prev, [target.id]: true }));
    setMobileErrorById((prev) => {
      if (!(target.id in prev)) return prev;
      const next = { ...prev };
      delete next[target.id];
      return next;
    });
    try {
      await inbox.replyItem(target, text);
      if ((mobileReplyDraftsRef.current[target.id] ?? '') === submittedDraft) {
        updateMobileReplyDraft(target.id, '');
        setMobileReplyItem((cur) => (cur?.id === target.id ? null : cur));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMobileErrorById((prev) => ({ ...prev, [target.id]: msg }));
    } finally {
      setMobileSendingById((prev) => {
        if (!(target.id in prev)) return prev;
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
    }
  };

  const queue = inbox.activeCoordinator?.queue ??
    inbox.status?.queue ?? {
      state: 'unbound' as const,
      queuedCount: 0,
      processingCount: 0,
      failedCount: 0,
      debounceSeconds: 10,
      maxWaitSeconds: 30,
      maxBatchSize: 10,
    };

  const stateSummary = useMemo(
    () =>
      buildBriefingStateSummary({
        isEn,
        rules: inbox.rules,
        memories: inbox.memories,
        activeCoordinator: inbox.activeCoordinator,
        sessions,
        queue,
      }),
    [isEn, inbox.rules, inbox.memories, inbox.activeCoordinator, sessions, queue],
  );

  const topCommandPresets = useMemo<readonly BriefingAssistPreset[]>(() => {
    const all = getHomeAssistPresets(isEn);
    const byId = new Map(all.map((p) => [p.id, p]));
    return [
      {
        ...(byId.get('by-project-cwd') ?? all[0]!),
        label: pick(isEn, '只收指定项目', 'Watch a project'),
      },
      {
        ...(byId.get('mute-session-keyword') ?? all[2]!),
        label: pick(isEn, '屏蔽噪音会话', 'Mute noisy sessions'),
      },
      {
        ...(byId.get('review-config') ?? all[all.length - 1]!),
        label: pick(isEn, '梳理当前配置', 'Review setup'),
      },
    ];
  }, [isEn]);

  return (
    <div className="pier-briefing-root" data-testid="briefing-view-root">
      <div className="pier-briefing-container">
        <InboxTopBar
          isEn={isEn}
          coordinators={inbox.status?.coordinators ?? []}
          activeCoordinator={inbox.activeCoordinator}
          sessions={sessions}
          queue={queue}
          flushing={inbox.flushing}
          assistOpen={assistOpen}
          onToggleAssist={() => setAssistOpen((v) => !v)}
          onOpenConfig={() => setConfigOpen(true)}
          onSelectCoordinator={(id) => {
            inbox.selectCoord(id);
            void inbox.refresh(id);
          }}
          onOpenCoordinatorSession={onSelectSession}
          onBindSession={inbox.quickBindSession}
          onCreateCoordinator={() => setEditorMode('create')}
          onFlushNow={() => void inbox.flushNow()}
        />

        {assistOpen && (
          <BriefingCommandBar
            testId="briefing-home-command-bar"
            locale={locale}
            surface="top"
            stateSummary={stateSummary}
            placeholder={pick(
              isEn,
              '告诉 Agent 你想怎么配，如：只收 AI Pier 的主控消息…',
              'Tell Agent how to configure your inbox, e.g. only watch AI Pier leads…',
            )}
            submitLabel={pick(isEn, '发送', 'Send')}
            presets={topCommandPresets}
            sessions={sessions}
            boundSessionId={inbox.activeCoordinator?.coordinatorSessionId}
            onAssist={onAssist}
            onOpenNewSession={onOpenNewSession}
            onAfterRouted={() => setAssistOpen(false)}
          />
        )}

        {showUnboundBanner && (
          <InboxUnboundBanner
            locale={locale}
            runtimes={targetRuntimes}
            sessions={sessions}
            createTarget={createTarget}
            stateSummary={stateSummary}
            onAssist={onAssist}
            onQuickCreate={inbox.createSession}
            onBindSession={inbox.quickBindSession}
            onOpenCustomModal={() => setEditorMode('create')}
          />
        )}

        <nav className="pier-inbox-tabs" role="tablist" data-testid="briefing-inbox-tabs">
          {(
            [
              ['pending', pick(isEn, '待处理', 'Pending'), tabCounts.pending],
              ['filtered', pick(isEn, '已过滤', 'Filtered'), tabCounts.filtered],
              ['done', pick(isEn, '已完成', 'Done'), tabCounts.done],
            ] as const
          ).map(([tabKey, label, count]) => (
            <button
              key={tabKey}
              type="button"
              role="tab"
              aria-selected={activeTab === tabKey}
              className={`pier-inbox-tab${activeTab === tabKey ? ' is-active' : ''}`}
              data-testid={`briefing-tab-${tabKey}`}
              onClick={() => setActiveTab(tabKey)}
            >
              <span>{label}</span>
              {count > 0 && <span className="pier-tab-count">{count}</span>}
            </button>
          ))}
        </nav>

        {inbox.loadError && (
          <div className="pier-inbox-inline-notice is-error" role="alert">
            <span className="pier-inbox-inline-notice-text">
              {pick(isEn, '加载失败：', 'Load failed: ')}
              {inbox.loadError}
            </span>
            <button
              type="button"
              className="pier-inbox-text-action"
              onClick={() => void inbox.refresh()}
            >
              {pick(isEn, '重试', 'Retry')}
            </button>
          </div>
        )}

        <main className="pier-inbox-list" data-testid="briefing-inbox-list">
          {inbox.loading ? (
            <div className="pier-inbox-empty">{pick(isEn, '加载中…', 'Loading…')}</div>
          ) : visibleItems.length === 0 ? (
            <div className="pier-inbox-empty" data-testid="briefing-empty-state">
              <strong>
                {activeTab === 'pending'
                  ? pick(isEn, '一切清爽，暂无待处理消息', 'Inbox zero — nothing pending')
                  : activeTab === 'filtered'
                    ? pick(isEn, '暂无已过滤或已代办消息', 'No filtered or auto-handled items')
                    : pick(isEn, '暂无已完成记录', 'No completed items yet')}
              </strong>
              <span>
                {pick(
                  isEn,
                  '命中规则的新会话消息会按你的偏好自动汇总于此。',
                  'New session replies matching your rules will arrive here automatically.',
                )}
              </span>
            </div>
          ) : (
            visibleItems.map((item) => (
              <InboxCard
                key={item.id}
                item={item}
                activeTab={activeTab}
                isEn={isEn}
                isMobile={isMobile}
                busy={inbox.busyItemId === item.id}
                onReply={inbox.replyItem}
                onOpenMobileReply={(target) => {
                  setMobileReplyItem(target);
                }}
                onResolve={(target) => void inbox.resolveItem(target)}
                onChangeBucket={(target, bucket) => void inbox.changeBucket(target, bucket)}
                onRetryTriage={(target) => void inbox.retryTriage(target)}
                onTeachRule={(target) => setTeachItem(target)}
                onSelectSession={onSelectSession}
              />
            ))
          )}
        </main>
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
                className="pier-drawer-close"
                data-testid="briefing-mobile-reply-close"
                aria-label={pick(isEn, '关闭', 'Close')}
                onClick={() => setMobileReplyItem(null)}
              >
                ×
              </button>
            </div>
            {mobileReplyItem.suggestedOptions.length > 0 && (
              <div className="pier-inbox-suggestions">
                {mobileReplyItem.suggestedOptions.map((opt, idx) => (
                  <button
                    key={`${idx}-${opt}`}
                    type="button"
                    className="pier-inbox-suggestion-link"
                    disabled={currentMobileSending}
                    onClick={() => updateMobileReplyDraft(mobileReplyItem.id, opt)}
                  >
                    {opt}
                  </button>
                ))}
              </div>
            )}
            <textarea
              className="pier-briefing-textarea"
              data-testid="briefing-mobile-reply-input"
              rows={3}
              value={currentMobileReplyText}
              onChange={(e) => updateMobileReplyDraft(mobileReplyItem.id, e.target.value)}
              placeholder={pick(
                isEn,
                '直接回复原会话并自动完成…',
                'Reply to source session and mark done…',
              )}
            />
            {currentMobileError && (
              <div
                className="pier-inbox-reply-error"
                data-testid="briefing-mobile-reply-error"
                role="alert"
              >
                {currentMobileError}
              </div>
            )}
            <button
              type="submit"
              className="pier-briefing-btn is-primary is-full"
              data-testid="briefing-mobile-reply-send"
              disabled={currentMobileSending || !currentMobileReplyText.trim()}
            >
              {currentMobileSending
                ? pick(isEn, '发送中…', 'Sending…')
                : pick(isEn, '发送并完成', 'Send & Done')}
            </button>
          </form>
        </div>
      )}

      <BriefingConfigDrawer
        open={configOpen}
        locale={locale}
        rules={inbox.rules}
        memories={inbox.memories}
        audits={inbox.audits}
        availableGroups={inbox.status?.availableGroups ?? []}
        hasTopologyProvider={inbox.status?.hasTopologyProvider}
        sessions={sessions}
        devices={derivedDevices}
        activeCoordinator={inbox.activeCoordinator}
        stateSummary={stateSummary}
        onAssist={onAssist}
        onOpenNewSession={onOpenNewSession}
        onClose={() => setConfigOpen(false)}
        onCreateRule={inbox.createRule}
        onUpdateRule={inbox.updateRule}
        onDeleteRule={inbox.deleteRule}
        onUpsertMemory={inbox.upsertMemory}
        onDeleteMemory={inbox.deleteMemory}
        onUpdateCoordinator={inbox.updateCoordinator}
        onSelectSession={onSelectSession}
      />

      <InboxTeachModal
        item={teachItem}
        isEn={isEn}
        onClose={() => setTeachItem(null)}
        onSaveMemory={inbox.upsertMemory}
        onCreateRule={inbox.createRule}
      />

      <CoordinatorEditorModal
        open={editorMode !== null}
        mode={editorMode ?? 'create'}
        isEn={isEn}
        theme={theme}
        coordinator={editorMode === 'edit' ? inbox.activeCoordinator : null}
        defaultPromptTemplate={inbox.status?.defaultPromptTemplate ?? ''}
        availableGroups={inbox.status?.availableGroups ?? []}
        sessions={sessions}
        runtimes={runtimes}
        onClose={() => setEditorMode(null)}
        onCreate={inbox.createCoordinator}
        onUpdate={inbox.updateCoordinator}
        onCreateSession={inbox.createSession}
      />
    </div>
  );
}
