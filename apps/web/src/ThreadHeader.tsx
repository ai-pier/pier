import { useState, type ReactNode } from 'react';
import {
  isBlockingSessionActivity,
  isDismissibleAttention,
  isRecentFailedSession,
  projectSessionActivity,
  type Activity,
  type Session,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { ActivityBadge } from './ActivityBadge.tsx';
import { AdaptiveSurface } from './AdaptiveSurface.tsx';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import { HeaderPlugins } from './thread-header/HeaderPlugins.tsx';
import { SessionHeaderIdentity } from './thread-header/SessionHeaderIdentity.tsx';
import type { SessionInfoProps } from './thread-header/SessionInfoList.tsx';
import { SessionMenu } from './thread-header/SessionMenu.tsx';
import { useInlinePlugins } from './thread-header/useInlinePlugins.ts';
import { useHeaderDensity } from './thread-header/useHeaderDensity.ts';
import { useToolsDialogOverlay } from './thread-header/useToolsDialogOverlay.ts';
import { ExternalElementSlot } from './workspace/ExternalElementSlot.tsx';

type HeaderProps = Omit<SessionInfoProps, 'session'> & {
  client?: PierClient;
  session?: Session;
  promptCount: number;
  navigatorOpen: boolean;
  onToggleNavigator(): void;
  onOpenNavigator(): void;
  attentionDismissed: boolean;
  attentionCount: number;
  onDismissAttention?(session: Session): void;
  onJumpToPending(): void;
  showDevice: boolean;
  onShare?(session: Session): void;
  onRename?(): void;
  onAddGroupMember?(): void;
  sessionGroupControl?: ReactNode;
  onCommands?(): void;
  onNewChat?(): void;
  sidePaneTriggers?: ReactNode;
  headerExtraContainer?: HTMLElement | null;
  titleOverride?: string;
  onOpenSidebar?(): void;
  connectionDegraded: boolean;
};

export function ThreadHeader({
  client,
  session,
  detail,
  providerLabels,
  promptCount,
  navigatorOpen,
  onToggleNavigator,
  onOpenNavigator,
  attentionCount,
  attentionDismissed,
  onDismissAttention,
  onJumpToPending,
  showDevice,
  onShare,
  onRename,
  onAddGroupMember,
  sessionGroupControl,
  onCommands,
  onNewChat,
  onManageProviders,
  sidePaneTriggers,
  headerExtraContainer,
  titleOverride,
  onOpenSidebar,
  connectionDegraded,
}: HeaderProps) {
  const { isEn } = useLocale();
  const { header, density, mobile } = useHeaderDensity();
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const close = () => setMenuAnchor(null);
  const menuOpen = Boolean(menuAnchor);
  const toggleMenu = (anchor: HTMLElement) => setMenuAnchor((prev) => (prev ? null : anchor));
  useToolsDialogOverlay(header, mobile);
  const title =
    titleOverride?.trim() || session?.title || (isEn ? 'Untitled session' : '未命名会话');
  const menuLabel = isEn ? 'Session menu' : '会话菜单';
  const outlineLabel = isEn ? 'Turn outline' : '对话目录';
  // Single-source native activity projection: unresolved approvals/questions override running/idle
  // while preserving non-blocking waiting[] and timing metadata.
  const activity: Activity | undefined =
    session || detail
      ? projectSessionActivity({
          activity: session?.activity,
          approvals: detail?.approvals,
          pendingQuestionsCount: detail?.pendingQuestions?.length,
        })
      : undefined;
  const pending = isBlockingSessionActivity(activity);
  const status = <ActivityBadge activity={activity} compact={!!activity?.waiting?.length} />;
  const failure =
    !!session &&
    !attentionDismissed &&
    isDismissibleAttention(session) &&
    (session.activity.state !== 'failed' || isRecentFailedSession(session));
  const alert = pending || failure || connectionDegraded;
  const inline = useInlinePlugins(header, density, alert, !!session);

  return (
    <>
      <header className="thread-head" data-density={density} ref={header}>
        <SessionHeaderIdentity
          session={session}
          title={title}
          density={density}
          compactPlugins={!inline}
          attentionCount={attentionCount}
          showDevice={showDevice}
          disconnected={connectionDegraded}
          status={status}
          pending={pending}
          alert={alert}
          menuOpen={menuOpen}
          onBack={onOpenSidebar}
          onMenu={toggleMenu}
          onJumpToPending={onJumpToPending}
        />
        <ExternalElementSlot
          element={headerExtraContainer}
          className="thread-head-extra"
          testId="host-session-header-extra"
        />
        {session && (
          <>
            {sessionGroupControl}
            {inline && <HeaderPlugins session={session} density="inline" />}
            <div className="thread-head-actions">
              {sidePaneTriggers}
              <button
                className="cnav-header-trigger"
                type="button"
                data-testid="conversation-nav-trigger"
                title={isEn ? `${outlineLabel} (⌘J)` : `${outlineLabel} (⌘J)`}
                aria-label={outlineLabel}
                aria-expanded={navigatorOpen}
                aria-haspopup="dialog"
                disabled={promptCount === 0}
                onClick={() => {
                  close();
                  onToggleNavigator();
                }}
              >
                <Icon name="list" size={15} />
                {!mobile && (
                  <span className="cnav-header-trigger-label">{isEn ? 'Prompts' : '提问记录'}</span>
                )}
                {promptCount > 0 && (
                  <span className="cnav-header-trigger-count" data-testid="conversation-nav-count">
                    {promptCount}
                  </span>
                )}
                {!mobile && <span className="cnav-header-trigger-kbd">⌘J</span>}
              </button>
              <button
                className="icon-button"
                type="button"
                data-testid="session-more-menu"
                data-alert={alert || undefined}
                aria-label={menuLabel}
                title={menuLabel}
                aria-expanded={menuOpen}
                aria-haspopup="dialog"
                onClick={(event) => toggleMenu(event.currentTarget)}
              >
                <Icon name="more" size={19} />
              </button>
            </div>
          </>
        )}
      </header>
      {session && (
        <AdaptiveSurface
          anchor={menuAnchor}
          title={menuLabel}
          testId="thread-surface"
          onClose={close}
        >
          {menuAnchor && (
            <SessionMenu
              client={client}
              session={session}
              title={title}
              detail={detail}
              providerLabels={providerLabels}
              disconnected={connectionDegraded}
              status={status}
              turnCount={promptCount}
              context={inline ? undefined : mobile ? 'sheet' : 'menu'}
              onOutline={() => {
                close();
                onOpenNavigator();
              }}
              onShare={onShare && (() => onShare(session))}
              onRename={onRename}
              onAddGroupMember={onAddGroupMember}
              onManageProviders={onManageProviders}
              onDismiss={
                failure && onDismissAttention ? () => onDismissAttention(session) : undefined
              }
              onNewChat={onNewChat}
              onCommands={onCommands}
              onClose={close}
            />
          )}
        </AdaptiveSurface>
      )}
    </>
  );
}
