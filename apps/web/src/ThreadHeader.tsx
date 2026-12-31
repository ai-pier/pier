import { useEffect, useState, type ReactNode } from 'react';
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
import { pushOverlay } from './mobile/useMobileNavStack.ts';
import { HeaderPlugins } from './thread-header/HeaderPlugins.tsx';
import { OutlineList, type OutlineProps } from './thread-header/OutlineList.tsx';
import { SessionHeaderIdentity } from './thread-header/SessionHeaderIdentity.tsx';
import type { SessionInfoProps } from './thread-header/SessionInfoList.tsx';
import { SessionMenu } from './thread-header/SessionMenu.tsx';
import { useInlinePlugins } from './thread-header/useInlinePlugins.ts';
import { useHeaderDensity } from './thread-header/useHeaderDensity.ts';
import { ExternalElementSlot } from './workspace/ExternalElementSlot.tsx';

type HeaderProps = OutlineProps &
  Omit<SessionInfoProps, 'session'> & {
    client?: PierClient;
    session?: Session;
    attentionDismissed: boolean;
    attentionCount: number;
    onDismissAttention?(session: Session): void;
    onJumpToPending(): void;
    showDevice: boolean;
    onShare?(session: Session): void;
    onRename?(): void;
    onCommands?(): void;
    onNewChat?(): void;
    sidePaneTriggers?: ReactNode;
    headerExtraContainer?: HTMLElement | null;
    onOpenSidebar?(): void;
    connectionDegraded: boolean;
  };

type Surface = { anchor: HTMLElement; view: 'session' | 'outline' };

export function ThreadHeader({
  client,
  session,
  detail,
  providerLabels,
  attentionCount,
  attentionDismissed,
  onDismissAttention,
  prompts,
  onJump,
  onJumpToPending,
  showDevice,
  onShare,
  onRename,
  onCommands,
  onNewChat,
  onManageProviders,
  sidePaneTriggers,
  headerExtraContainer,
  onOpenSidebar,
  connectionDegraded,
}: HeaderProps) {
  const { isEn } = useLocale();
  const { header, density, mobile } = useHeaderDensity();
  const [surface, setSurface] = useState<Surface>();
  const close = () => setSurface(undefined);
  const menuOpen = surface?.view === 'session';
  const outlineOpen = surface?.view === 'outline';
  function toggle(anchor: HTMLElement, view: Surface['view']) {
    setSurface((prev) => (prev?.view === view ? undefined : { anchor, view }));
  }

  // The tools component owns its native dialog. Mirror its actual open lifetime in history.
  useEffect(() => {
    const root = header.current;
    if (!mobile || !root) return;
    let release: (() => void) | undefined;
    function toolsChanged(event: Event) {
      const dialog = event.target;
      if (!(dialog instanceof HTMLDialogElement) || !dialog.matches('.pier-sp-tools-sheet')) return;
      if (dialog.open) release = pushOverlay('tools', () => dialog.close());
      else {
        release?.();
        release = undefined;
      }
    }
    root.addEventListener('toggle', toolsChanged, true);
    return () => {
      root.removeEventListener('toggle', toolsChanged, true);
      release?.();
    };
  }, [mobile, header]);

  const title = session?.title || (isEn ? 'Untitled session' : '未命名会话');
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
          onMenu={(anchor) => toggle(anchor, 'session')}
          onJumpToPending={onJumpToPending}
        />
        <ExternalElementSlot
          element={headerExtraContainer}
          className="thread-head-extra"
          testId="host-session-header-extra"
        />
        {session && (
          <>
            {inline && <HeaderPlugins session={session} density="inline" />}
            <div className="thread-head-actions">
              {sidePaneTriggers}
              {!mobile && (
                <button
                  className="icon-button"
                  type="button"
                  title={outlineLabel}
                  aria-label={outlineLabel}
                  aria-expanded={outlineOpen}
                  aria-haspopup="dialog"
                  disabled={!prompts.length}
                  onClick={(event) => toggle(event.currentTarget, 'outline')}
                >
                  <Icon name="list" size={17} />
                </button>
              )}
              <button
                className="icon-button"
                type="button"
                data-testid="session-more-menu"
                data-alert={alert || undefined}
                aria-label={menuLabel}
                title={menuLabel}
                aria-expanded={menuOpen}
                aria-haspopup="dialog"
                onClick={(event) => toggle(event.currentTarget, 'session')}
              >
                <Icon name="more" size={19} />
              </button>
            </div>
          </>
        )}
      </header>
      {session && (
        <AdaptiveSurface
          anchor={surface?.anchor ?? null}
          title={outlineOpen ? outlineLabel : menuLabel}
          testId="thread-surface"
          onClose={close}
        >
          {surface &&
            (outlineOpen ? (
              <OutlineList
                prompts={prompts}
                onJump={(id) => {
                  close();
                  onJump(id);
                }}
              />
            ) : (
              <SessionMenu
                client={client}
                session={session}
                title={title}
                detail={detail}
                providerLabels={providerLabels}
                disconnected={connectionDegraded}
                status={status}
                turnCount={prompts.length}
                context={inline ? undefined : mobile ? 'sheet' : 'menu'}
                onOutline={() => setSurface({ ...surface, view: 'outline' })}
                onShare={onShare && (() => onShare(session))}
                onRename={onRename}
                onManageProviders={onManageProviders}
                onDismiss={
                  failure && onDismissAttention ? () => onDismissAttention(session) : undefined
                }
                onNewChat={onNewChat}
                onCommands={onCommands}
                onClose={close}
              />
            ))}
        </AdaptiveSurface>
      )}
    </>
  );
}
