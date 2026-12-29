import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierSidePaneClient, PierWebPluginHost } from '@ai-pier/core/plugin';
import { BriefingAssistBar } from './BriefingAssistBar.tsx';
import { buildBriefingStateSummary, getHomeAssistPresets } from './briefing-assist-presets.ts';
import { BriefingMemoryModal } from './BriefingMemoryModal.tsx';
import { CoordinatorEditorModal } from './CoordinatorEditorModal.tsx';
import { InboxCard } from './InboxCard.tsx';
import { InboxRulesModal } from './InboxRulesModal.tsx';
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
}: BriefingViewProps) {
  const isEn = locale === 'en';
  const isMobile = useIsMobileWidth();

  const [activeTab, setActiveTab] = useState<InboxTab>('action_needed');
  const inbox = useBriefingInbox({
    client,
    isEn,
    activeTab,
    catalogRevision,
    onBadgeCountChange,
    onStatusChange,
  });

  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [homeAssistExpanded, setHomeAssistExpanded] = useState<boolean | null>(null);
  const [teachItem, setTeachItem] = useState<BriefingItem | null>(null);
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
  }, [client, targetDeviceId, catalogRevision]);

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
    if (activeTab === 'action_needed') {
      return inbox.items.filter((i) => i.status === 'open' && i.bucket === 'action_needed');
    }
    if (activeTab === 'review') {
      return inbox.items.filter((i) => i.status === 'open' && i.bucket === 'review');
    }
    if (activeTab === 'filtered') {
      return inbox.items.filter((i) => i.status === 'open' && i.bucket === 'filtered');
    }
    if (activeTab === 'auto_handled') {
      return inbox.items.filter((i) => i.bucket === 'auto_handled');
    }
    return inbox.items;
  }, [inbox.items, activeTab]);

  const tabCounts = useMemo(() => {
    const counts = inbox.activeCoordinator?.counts ?? inbox.status?.counts;
    if (counts) {
      const all =
        counts.actionNeeded + counts.review + counts.filtered + counts.snoozed + counts.done;
      return {
        actionNeeded: counts.actionNeeded,
        review: counts.review,
        filtered: counts.filtered,
        autoHandled: counts.autoHandled,
        all,
      };
    }
    return { actionNeeded: 0, review: 0, filtered: 0, autoHandled: 0, all: inbox.items.length };
  }, [inbox.activeCoordinator, inbox.status, inbox.items.length]);

  const handleMobileReplySubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!mobileReplyItem || !mobileReplyText.trim()) return;
    const target = mobileReplyItem;
    const text = mobileReplyText.trim();
    setMobileReplyItem(null);
    setMobileReplyText('');
    await inbox.replyItem(target, text);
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
  const showUnboundBanner = !inbox.loading && !inbox.activeCoordinator?.coordinatorSessionId;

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
  const homeAssistPresets = useMemo(() => getHomeAssistPresets(isEn), [isEn]);
  const isHomeAssistOpen = homeAssistExpanded ?? !isMobile;

  return (
    <div className="pier-briefing-root" data-testid="briefing-view-root">
      <div className="pier-briefing-container">
        <InboxTopBar
          isEn={isEn}
          coordinators={inbox.status?.coordinators ?? []}
          activeCoordinator={inbox.activeCoordinator}
          queue={queue}
          flushing={inbox.flushing}
          refreshing={inbox.refreshing}
          onSelectCoordinator={(id) => {
            inbox.selectCoord(id);
            void inbox.refresh(id);
          }}
          onFlushNow={() => void inbox.flushNow()}
          onOpenRules={() => setRulesOpen(true)}
          onOpenMemory={() => setMemoryOpen(true)}
          onOpenSettings={() => setEditorMode('edit')}
          onOpenCoordinatorSession={onSelectSession}
          onCreateCoordinator={() => setEditorMode('create')}
          onRefresh={() => void inbox.refresh()}
        />

        {showUnboundBanner ? (
          <InboxUnboundBanner
            locale={locale}
            theme={theme}
            runtimes={targetRuntimes}
            sessions={sessions}
            createTarget={createTarget}
            stateSummary={stateSummary}
            onAssist={onAssist}
            onQuickCreate={inbox.createSession}
            onBindSession={inbox.quickBindSession}
            onOpenCustomModal={() => setEditorMode('create')}
          />
        ) : (
          !inbox.loading && (
            <section
              className="pier-briefing-home-assist-section"
              data-testid="briefing-home-assist-section"
            >
              {isHomeAssistOpen ? (
                <BriefingAssistBar
                  testId="briefing-home-assist-bar"
                  locale={locale}
                  theme={theme}
                  variant="compact"
                  title={pick(
                    isEn,
                    '让 Agent 帮你调整收件箱规则、合批或分拣习惯',
                    'Ask any agent to configure rules, batching, or triage habits',
                  )}
                  statusSummary={stateSummary}
                  stateSummary={stateSummary}
                  presets={homeAssistPresets}
                  sessions={sessions}
                  boundSessionId={inbox.activeCoordinator?.coordinatorSessionId}
                  onAssist={onAssist}
                  manualAction={
                    <button
                      type="button"
                      className="pier-assist-manual-btn"
                      data-testid="briefing-home-assist-collapse"
                      onClick={() => setHomeAssistExpanded(false)}
                    >
                      <span>{pick(isEn, '收起', 'Hide')}</span>
                    </button>
                  }
                />
              ) : (
                <div
                  className="pier-briefing-home-assist-strip"
                  data-testid="briefing-home-assist-strip"
                >
                  <div className="pier-briefing-home-assist-strip-copy">
                    <strong>{pick(isEn, 'Agent 对话代配', 'Agent-Assisted Setup')}</strong>
                    <span>{stateSummary}</span>
                  </div>
                  <button
                    type="button"
                    className="pier-briefing-btn is-sm is-primary"
                    data-testid="briefing-home-assist-expand"
                    onClick={() => setHomeAssistExpanded(true)}
                  >
                    {pick(isEn, '让 Agent 帮我配', 'Configure with Agent')}
                  </button>
                </div>
              )}
            </section>
          )
        )}

        <nav className="pier-inbox-tabs" role="tablist" data-testid="briefing-inbox-tabs">
          {(
            [
              [
                'action_needed',
                pick(isEn, '待我处理', 'Action Needed'),
                tabCounts.actionNeeded,
                true,
              ],
              ['review', pick(isEn, '待过目', 'Review'), tabCounts.review, false],
              ['filtered', pick(isEn, '已过滤', 'Filtered'), tabCounts.filtered, false],
              ['auto_handled', pick(isEn, '已代办', 'Auto-Handled'), tabCounts.autoHandled, false],
              ['all', pick(isEn, '全部 / 已处理', 'All / Done'), tabCounts.all, false],
            ] as const
          ).map(([tabKey, label, count, isDanger]) => (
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
              {count > 0 && (
                <span className={`pier-inbox-tab-badge${isDanger ? ' is-danger' : ''}`}>
                  {count}
                </span>
              )}
            </button>
          ))}
          {activeTab === 'review' && tabCounts.review > 0 && (
            <button
              type="button"
              className="pier-briefing-btn is-sm is-ghost pier-inbox-mark-all"
              data-testid="briefing-mark-review-done-btn"
              onClick={() => void inbox.markReviewDone()}
            >
              {pick(isEn, '全部已阅', 'Mark All Read')}
            </button>
          )}
        </nav>

        {inbox.loadError && (
          <div className="pier-briefing-error-banner" role="alert">
            <div className="pier-briefing-error-copy">
              <strong>{pick(isEn, '加载失败', 'Load failed')}</strong>
              <p>{inbox.loadError}</p>
            </div>
            <button
              type="button"
              className="pier-briefing-btn is-sm"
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
                {activeTab === 'action_needed'
                  ? pick(
                      isEn,
                      '太棒了，当前没有需要你处理的会话消息',
                      'All clear — no session messages need your action',
                    )
                  : pick(isEn, '该分类下暂无消息', 'No messages in this tab')}
              </strong>
              <span>
                {pick(
                  isEn,
                  '来源会话发出新回复时，会按你的路由规则自动入箱并由目标会话智能分拣。',
                  'New replies matching your routing rules will appear here and be triaged automatically.',
                )}
              </span>
            </div>
          ) : (
            visibleItems.map((item) => (
              <InboxCard
                key={item.id}
                item={item}
                isEn={isEn}
                isMobile={isMobile}
                busy={inbox.busyItemId === item.id}
                onReply={inbox.replyItem}
                onOpenMobileReply={(target) => {
                  setMobileReplyItem(target);
                  setMobileReplyText('');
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
                '输入回复并直接发回原主控，自动消红点…',
                'Reply directly to the lead session and clear badge…',
              )}
            />
            <button
              type="submit"
              className="pier-briefing-btn is-primary is-full"
              data-testid="briefing-mobile-reply-send"
              disabled={!mobileReplyText.trim()}
            >
              {pick(isEn, '发送并消红点', 'Send & Clear')}
            </button>
          </form>
        </div>
      )}

      <InboxRulesModal
        open={rulesOpen}
        locale={locale}
        theme={theme}
        rules={inbox.rules}
        availableGroups={inbox.status?.availableGroups ?? []}
        hasTopologyProvider={inbox.status?.hasTopologyProvider}
        sessions={sessions}
        devices={derivedDevices}
        activeCoordinator={inbox.activeCoordinator}
        stateSummary={stateSummary}
        onAssist={onAssist}
        onClose={() => setRulesOpen(false)}
        onCreateRule={inbox.createRule}
        onUpdateRule={inbox.updateRule}
        onDeleteRule={inbox.deleteRule}
        onUpdateCoordinator={inbox.updateCoordinator}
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

      <BriefingMemoryModal
        open={memoryOpen}
        locale={locale}
        theme={theme}
        memories={inbox.memories}
        audits={inbox.audits}
        sessions={sessions}
        boundSessionId={inbox.activeCoordinator?.coordinatorSessionId}
        stateSummary={stateSummary}
        onAssist={onAssist}
        onClose={() => setMemoryOpen(false)}
        onUpsertMemory={inbox.upsertMemory}
        onDeleteMemory={inbox.deleteMemory}
        onSelectSession={onSelectSession}
      />
    </div>
  );
}
