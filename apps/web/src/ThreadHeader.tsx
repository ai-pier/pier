import { useEffect, useState, type ReactNode } from 'react';
import { isDismissibleAttention, type Activity, type Session } from '@ai-pier/core';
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

type HeaderProps = OutlineProps &
  Omit<SessionInfoProps, 'session'> & {
    session?: Session;
    attentionDismissed: boolean;
    attentionCount: number;
    onDismissAttention?(session: Session): void;
    onJumpToPending(): void;
    showDevice: boolean;
    onShare?(session: Session): void;
    sidePaneTriggers?: ReactNode;
    onOpenSidebar?(): void;
    connectionDegraded: boolean;
  };

type Surface = { anchor: HTMLElement; view: 'session' | 'outline' };

export function ThreadHeader({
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
  onManageProviders,
  sidePaneTriggers,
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
  // Actionable cards take precedence over the runtime's background activity label.
  const activity: Activity | undefined = detail?.approvals?.length
    ? { state: 'waiting-approval' }
    : detail?.pendingQuestions?.length
      ? { state: 'waiting-input' }
      : session?.activity;
  const pending = activity?.state === 'waiting-approval' || activity?.state === 'waiting-input';
  const status = <ActivityBadge activity={activity} compact={!!activity?.waiting?.length} />;
  const failure = !!session && !attentionDismissed && isDismissibleAttention(session);
  const alert = pending || failure || connectionDegraded;
  const inline = useInlinePlugins(header, density, alert, !!session);

  // Only the workspace owns these actions. Resolve the mounted controls when the menu opens.
  const workspace = menuOpen ? surface.anchor.closest('.app-frame') : null;
  const commands = workspace?.querySelector<HTMLButtonElement>(
    '[data-testid="command-palette-trigger"]',
  );
  const newChat =
    onOpenSidebar &&
    workspace?.querySelector<HTMLButtonElement>('[data-testid="sidebar-new-chat"]');

  return (
    <>
      <header className="thread-head" data-density={density} ref={header}>
        <SessionHeaderIdentity
          session={session}
          title={title}
          density={density}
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
                onManageProviders={onManageProviders}
                onDismiss={
                  failure && onDismissAttention ? () => onDismissAttention(session) : undefined
                }
                onNewChat={newChat ? () => newChat.click() : undefined}
                onCommands={commands ? () => commands.click() : undefined}
                onClose={close}
              />
            ))}
        </AdaptiveSurface>
      )}
    </>
  );
}
