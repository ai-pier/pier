import { useEffect, useState } from 'react';
import type { Session, SessionPromptEntry } from '@ai-pier/core';
import { PierSheet } from '@ai-pier/react';
import { useLocale } from '../i18n.tsx';
import { useMobileOverlay } from '../mobile/useMobileNavStack.ts';
import { PromptNavigatorList, type PromptJumpTarget } from './PromptNavigatorList.tsx';
import { RecentSessionsList } from './RecentSessionsList.tsx';

export type NavigatorTab = 'prompts' | 'sessions';

export interface ConversationNavigatorDrawerProps {
  open: boolean;
  mobile: boolean;
  sessionId: string;
  prompts: readonly SessionPromptEntry[];
  humanCount: number;
  syntheticCount: number;
  loading?: boolean;
  loadedMessageIds: ReadonlySet<string>;
  activePromptId?: string;
  catalogSessions?: readonly Session[];
  onSelectSession?(sessionId: string): void;
  onJump(target: PromptJumpTarget): void;
  onClose(): void;
}

export function ConversationNavigatorDrawer({
  open,
  mobile,
  sessionId,
  prompts,
  humanCount,
  syntheticCount,
  loading,
  loadedMessageIds,
  activePromptId,
  catalogSessions,
  onSelectSession,
  onJump,
  onClose,
}: ConversationNavigatorDrawerProps) {
  const { locale, isEn } = useLocale();
  const [tab, setTab] = useState<NavigatorTab>('prompts');

  // Every open resets mobile default tab back to "My Prompts" per Scheme A design.
  useEffect(() => {
    if (open) setTab('prompts');
  }, [open, sessionId]);

  useMobileOverlay(mobile && open, 'conversation-navigator', onClose);

  useEffect(() => {
    if (!open || mobile) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, mobile, onClose]);

  const activeSessionCount = catalogSessions?.filter((item) => !item.archived).length ?? 0;
  const showRecentTab = mobile && Boolean(onSelectSession) && activeSessionCount > 0;
  const displayPromptCount = humanCount > 0 ? humanCount : prompts.length;

  const handleJump = (target: PromptJumpTarget) => {
    if (mobile) onClose();
    onJump(target);
  };

  const handleSelectSession = (targetId: string) => {
    onClose();
    if (targetId !== sessionId) onSelectSession?.(targetId);
  };

  if (mobile) {
    return (
      <PierSheet
        open={open}
        title={isEn ? 'Conversation Navigator' : '对话导航'}
        locale={locale}
        className="thread-sheet cnav-mobile-sheet"
        testId="conversation-navigator-sheet"
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
      >
        {open && (
          <div className="cnav-sheet-body">
            {showRecentTab && (
              <div
                className="cnav-tabs"
                role="tablist"
                aria-label={isEn ? 'Navigator views' : '导航视图'}
              >
                <button
                  type="button"
                  role="tab"
                  className="cnav-tab"
                  data-testid="navigator-tab-prompts"
                  aria-selected={tab === 'prompts'}
                  onClick={() => setTab('prompts')}
                >
                  {isEn ? `My Prompts (${displayPromptCount})` : `我的提问 (${displayPromptCount})`}
                </button>
                <button
                  type="button"
                  role="tab"
                  className="cnav-tab"
                  data-testid="navigator-tab-sessions"
                  aria-selected={tab === 'sessions'}
                  onClick={() => setTab('sessions')}
                >
                  {isEn ? `Recent (${activeSessionCount})` : `最近会话 (${activeSessionCount})`}
                </button>
              </div>
            )}
            {tab === 'prompts' || !showRecentTab ? (
              <PromptNavigatorList
                prompts={prompts}
                humanCount={humanCount}
                syntheticCount={syntheticCount}
                loading={loading}
                loadedMessageIds={loadedMessageIds}
                activePromptId={activePromptId}
                compact
                onJump={handleJump}
              />
            ) : (
              <RecentSessionsList
                sessions={catalogSessions ?? []}
                currentSessionId={sessionId}
                onSelectSession={handleSelectSession}
              />
            )}
          </div>
        )}
      </PierSheet>
    );
  }

  if (!open) return null;

  return (
    <aside
      className="cnav-desktop-drawer"
      data-testid="conversation-navigator-drawer"
      aria-label={isEn ? 'My Prompts' : '我的提问'}
    >
      <div className="cnav-drawer-header">
        <h3>{isEn ? `My Prompts (${displayPromptCount})` : `我的提问 (${displayPromptCount})`}</h3>
        <button
          type="button"
          className="cnav-drawer-close"
          data-testid="navigator-drawer-close"
          onClick={onClose}
        >
          <kbd>⌘J</kbd>
          <span>{isEn ? 'Close' : '收起'}</span>
        </button>
      </div>
      <PromptNavigatorList
        prompts={prompts}
        humanCount={humanCount}
        syntheticCount={syntheticCount}
        loading={loading}
        loadedMessageIds={loadedMessageIds}
        activePromptId={activePromptId}
        onJump={handleJump}
      />
    </aside>
  );
}
