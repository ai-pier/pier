import { memo, useEffect, useLayoutEffect, useMemo, useRef, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  agentName,
  canArchiveSession,
  isSessionAttentionDismissed,
  isDismissibleAttention,
  isRecentFailedSession,
  isTerminalSessionActivity,
  projectSessionActivity,
  type Session,
} from '@ai-pier/core';
import type {
  SidebarSessionAction,
  SidebarSessionRowOptions,
  SidebarSessionMenuItem,
} from '@ai-pier/core/plugin';
import type { PierWebPluginRuntime } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { AgentLogo } from './AgentLogo.tsx';
import { ActivityBadge, DeviceBadge } from './Badges.tsx';
import { basenameOf } from '../primitives/shared.ts';
import type { PierSessionSidebarProps } from './types.ts';
import type { useRowMenu } from './RowMenu.tsx';

const dates = {
  en: new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }),
  zh: new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' }),
};
const time = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
let cachedTodayMinute = -1;
let cachedTodayKey = '';
function currentTodayKey(): string {
  const minute = Math.floor(Date.now() / 60_000);
  if (minute !== cachedTodayMinute) {
    cachedTodayMinute = minute;
    cachedTodayKey = new Date(minute * 60_000).toDateString();
  }
  return cachedTodayKey;
}
function displayTime(stamp: string, locale: 'zh' | 'en') {
  const at = new Date(stamp);
  if (Number.isNaN(at.getTime())) return '';
  return at.toDateString() === currentTodayKey() ? time.format(at) : dates[locale].format(at);
}

const ARCHIVE_MENU_ITEM_IDS = new Set(['archive', 'restore']);

export type SessionRowProps = Omit<PierSessionSidebarProps, 'selectedSessionId'>;

export interface RowContext {
  props: SessionRowProps;
  host?: PierWebPluginRuntime;
  attention: ReadonlySet<string>;
  attentionMode: boolean;
  dismissals?: PierSessionSidebarProps['dismissals'];
  onDismissAttention?: PierSessionSidebarProps['onDismissAttention'];
  onRenameSession?: (session: Session) => void;
  onArchiveSession?: (session: Session, archived: boolean) => void;
  pinnedSessionIds?: ReadonlySet<string>;
  onTogglePinSession?: (session: Session) => void;
  archivingIds?: ReadonlySet<string>;
  menu: RowMenuApi;
}

export type RowMenuApi = Pick<
  ReturnType<typeof useRowMenu>,
  'setOpenRowMenu' | 'openSessionMenuAt'
>;

function SessionRowImpl({
  options: rowOptions,
  context,
  container,
  selected = false,
  menuOpen = false,
}: {
  options: SidebarSessionRowOptions;
  context: RowContext;
  container?: HTMLElement;
  selected?: boolean;
  menuOpen?: boolean;
}) {
  const {
    host,
    attention,
    attentionMode,
    dismissals,
    onDismissAttention,
    onRenameSession,
    onArchiveSession,
    pinnedSessionIds,
    onTogglePinSession,
    archivingIds,
    menu,
    props,
  } = context;
  const {
    locale = 'zh',
    providerLabels,
    onSelectSession: onPick,
    onPrewarmSession,
    renderSessionExtra,
  } = props;
  const { setOpenRowMenu, openSessionMenuAt } = menu;
  const lpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lpOrigin = useRef<{ x: number; y: number } | null>(null);
  const lpStop = useRef<(() => void) | null>(null);
  const lpFired = useRef(false);
  useEffect(
    () => () => {
      if (lpTimer.current) clearTimeout(lpTimer.current);
      lpStop.current?.();
    },
    [],
  );
  const isEn = locale === 'en';
  const s = rowOptions.session;
  const projectedActivity = projectSessionActivity({ activity: s.activity });
  function attentionReasonTooltip(
    s: Session,
    rowOptions?: Pick<SidebarSessionRowOptions, 'pills' | 'subtitle' | 'subtitleTitle'>,
  ): string | undefined {
    const state = projectedActivity.state;
    if (
      !rowOptions?.pills?.length &&
      !rowOptions?.subtitleTitle &&
      !rowOptions?.subtitle &&
      state !== 'waiting-approval' &&
      state !== 'waiting-input' &&
      state !== 'failed'
    ) {
      return undefined;
    }
    const reasons: string[] = [];
    const pillReasons = (rowOptions?.pills ?? []).map((p) => p.title).filter(Boolean) as string[];
    if (pillReasons.length) reasons.push(...pillReasons);
    else if (rowOptions?.subtitleTitle || rowOptions?.subtitle) {
      reasons.push(rowOptions.subtitleTitle || rowOptions.subtitle || '');
    }
    const dismissed = isSessionAttentionDismissed(s, dismissals);
    if (state === 'waiting-approval') {
      reasons.push(isEn ? 'Waiting for approval' : '等待审批');
    } else if (state === 'waiting-input') {
      reasons.push(isEn ? 'Waiting for your answer' : '等待提问回复');
    } else if (state === 'failed' && !dismissed && !s.archived && isRecentFailedSession(s)) {
      reasons.push(isEn ? 'Last turn failed' : '执行失败');
    }
    if (!reasons.length) return undefined;
    const prefix = isEn ? 'Needs Attention: ' : '待介入原因：';
    return prefix + [...new Set(reasons)].join(' · ');
  }

  const isHostRow = !container;
  const isArchived = s.archived === true;
  const isArchiving = Boolean(archivingIds?.has(s.id));
  const isPinnable = Boolean(
    onTogglePinSession && !isArchived && (rowOptions.pinnable ?? isHostRow),
  );
  const isPinned = Boolean(isPinnable && pinnedSessionIds?.has(s.id));

  let cachedPluginItems: readonly SidebarSessionMenuItem[] | undefined;
  function getPluginItems(): readonly SidebarSessionMenuItem[] {
    if (cachedPluginItems !== undefined) return cachedPluginItems;
    const contributed = rowOptions?.menuItems ?? host?.sessionMenuItems(s, { isEn }) ?? [];
    cachedPluginItems = props.sessionMenuItems
      ? [...contributed, ...props.sessionMenuItems(s)]
      : contributed;
    return cachedPluginItems;
  }
  function pluginProvidesArchive(): boolean {
    if (!rowOptions?.menuItems && !props.sessionMenuItems && !host) return false;
    return getPluginItems().some((item) => ARCHIVE_MENU_ITEM_IDS.has(item.id));
  }
  function buildMenuItems(): readonly SidebarSessionMenuItem[] {
    const pluginItems = getPluginItems();
    const pluginHasArchive = pluginItems.some((item) => ARCHIVE_MENU_ITEM_IDS.has(item.id));
    const canHostArchive = !!onArchiveSession && (isArchived || !pluginHasArchive);
    let archiveMenuItem: SidebarSessionMenuItem | undefined;
    if (canHostArchive) {
      if (isArchived) {
        archiveMenuItem = {
          id: 'session-restore',
          label: !pluginHasArchive
            ? isEn
              ? 'Restore session'
              : '还原会话'
            : isEn
              ? 'Unarchive in Pier'
              : '取消 Pier 归档',
          icon: 'restore',
          disabled: isArchiving,
          onSelect: () => onArchiveSession(s, false),
        };
      } else if (canArchiveSession(s)) {
        archiveMenuItem = {
          id: 'session-archive',
          label: isEn ? 'Archive session' : '归档会话',
          icon: 'archive',
          disabled: isArchiving,
          onSelect: () => onArchiveSession(s, true),
        };
      } else {
        archiveMenuItem = {
          id: 'session-archive',
          label: isEn ? 'Archive session' : '归档会话',
          description:
            s.activity.state === 'unknown'
              ? isEn
                ? 'Status unavailable'
                : '状态未知，暂不可归档'
              : isEn
                ? 'Stop session first'
                : '需先停止运行',
          icon: 'archive',
          disabled: true,
        };
      }
    }
    const hostItems: SidebarSessionMenuItem[] = [];
    if (onRenameSession) {
      hostItems.push({
        id: 'rename',
        label: isEn ? 'Rename' : '重命名',
        icon: 'pencil',
        onSelect: () => onRenameSession(s),
      });
    }
    if (isPinnable && onTogglePinSession) {
      hostItems.push({
        id: 'session-pin',
        label: isPinned ? (isEn ? 'Unpin' : '取消置顶') : isEn ? 'Pin to top' : '置顶会话',
        icon: 'pin',
        onSelect: () => onTogglePinSession(s),
      });
    }
    if (archiveMenuItem) hostItems.push(archiveMenuItem);
    if (!hostItems.length) return pluginItems;
    if (!pluginItems.length) return hostItems;
    return [...hostItems, { ...pluginItems[0], dividerBefore: true }, ...pluginItems.slice(1)];
  }

  const pills = rowOptions?.pills;
  const rowAction = rowOptions?.action;
  const isDismissed = isSessionAttentionDismissed(s, dismissals);
  const canDismiss =
    !isArchived && !isDismissed && isDismissibleAttention(s) && !!onDismissAttention;
  const hasPrimaryDismiss = Boolean(rowAction || canDismiss);

  let hostQuickAction: SidebarSessionAction | undefined;
  if (
    !hasPrimaryDismiss &&
    !rowOptions?.quickAction &&
    onArchiveSession &&
    !pluginProvidesArchive()
  ) {
    if (isArchived) {
      hostQuickAction = {
        label: isEn ? 'Restore session' : '还原会话',
        title: isEn ? 'Restore to session list' : '还原到会话列表',
        icon: 'restore',
        testId: 'session-quick-restore-btn',
        onClick: () => {
          if (!isArchiving) onArchiveSession(s, false);
        },
      };
    } else if (canArchiveSession(s)) {
      hostQuickAction = {
        label: isEn ? 'Archive session' : '归档会话',
        title: isEn ? 'Archive stopped session' : '归档已停止会话',
        icon: 'archive',
        testId: 'session-quick-archive-btn',
        onClick: () => {
          if (!isArchiving) onArchiveSession(s, true);
        },
      };
    }
  }
  const quickAction = rowOptions?.quickAction ?? hostQuickAction;
  const showQuickAction = Boolean(!hasPrimaryDismiss && quickAction);
  const hasMenu =
    Boolean(onRenameSession) ||
    isPinnable ||
    Boolean(onArchiveSession && (isArchived || !pluginProvidesArchive())) ||
    (rowOptions?.menuItems !== undefined && rowOptions.menuItems.length > 0) ||
    getPluginItems().length > 0;
  const isMenuOpenHere = menuOpen;
  const hasActiveStatus =
    !isDismissed && projectedActivity.state !== 'idle' && projectedActivity.state !== 'unknown';
  const hasWaiting =
    !isTerminalSessionActivity(projectedActivity) &&
    !!projectedActivity.waiting &&
    projectedActivity.waiting.length > 0;
  const rowTooltip = attentionReasonTooltip(s, rowOptions);

  const onRowPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    onPrewarmSession?.(s.id);
    if (!hasMenu || (event.pointerType === 'mouse' && event.button !== 0)) return;
    lpStop.current?.();
    lpFired.current = false;
    lpOrigin.current = { x: event.clientX, y: event.clientY };
    const stop = () => {
      if (lpTimer.current) clearTimeout(lpTimer.current);
      lpTimer.current = null;
      lpOrigin.current = null;
      window.removeEventListener('scroll', stop, true);
      window.removeEventListener('pointerup', stop, true);
      window.removeEventListener('pointercancel', stop, true);
      window.removeEventListener('blur', stop);
      lpStop.current = null;
    };
    lpStop.current = stop;
    window.addEventListener('scroll', stop, true);
    window.addEventListener('pointerup', stop, true);
    window.addEventListener('pointercancel', stop, true);
    window.addEventListener('blur', stop);
    lpTimer.current = setTimeout(() => {
      stop();
      lpFired.current = true;
      const items = buildMenuItems();
      if (items.length) openSessionMenuAt(s.id, items, event.clientX, event.clientY);
    }, 500);
  };
  const onRowPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const origin = lpOrigin.current;
    if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 8)
      lpStop.current?.();
  };
  const cancelRowPress = () => lpStop.current?.();

  const indent = Math.min(rowOptions.indent ?? 0, 4);
  const className =
    'session-item' +
    (hasPrimaryDismiss ? ' has-dismiss' : '') +
    (showQuickAction ? ' has-quick-action' : '') +
    (hasMenu ? ' has-row-menu' : '') +
    (isMenuOpenHere ? ' is-menu-open' : '') +
    (attentionMode ? ' is-attention-mode' : '') +
    (indent ? ' is-nested-session' : '') +
    (rowOptions.muted ? ' is-muted-session' : '') +
    (isPinned ? ' is-pinned-session' : '');
  useLayoutEffect(() => {
    if (!container) return;
    container.className = className;
    container.style.setProperty('--session-depth', String(indent));
  }, [container, className, indent]);
  const content = (
    <>
      <button
        className="session-row"
        type="button"
        aria-current={selected ? 'true' : undefined}
        title={rowTooltip}
        data-testid="session-row"
        data-session-id={s.id}
        data-pinned={isPinned ? 'true' : undefined}
        onClick={(event) => {
          if (!lpFired.current) return onPick(s.id);
          lpFired.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
        onPointerDown={onRowPointerDown}
        onTouchStart={() => onPrewarmSession?.(s.id)}
        onPointerMove={onRowPointerMove}
        onPointerUp={cancelRowPress}
        onPointerCancel={cancelRowPress}
        onContextMenu={(event) => {
          if (!hasMenu) return;
          const items = buildMenuItems();
          if (!items.length) return;
          event.preventDefault();
          openSessionMenuAt(s.id, items, event.clientX, event.clientY);
        }}
      >
        <span className="row-main">
          <AgentLogo agent={s.agent} label={s.agentLabel} size="sm" decorative />
          <span className="row-title">
            <strong>{s.title || (isEn ? 'Untitled Session' : '未命名会话')}</strong>
          </span>
          {isPinned && (
            <span
              className="row-pin-icon"
              data-testid="session-pin-indicator"
              title={isEn ? 'Pinned' : '已置顶'}
              aria-label={isEn ? 'Pinned' : '已置顶'}
            >
              <Icon name="pin" size={11} />
            </span>
          )}
          <time className="row-time" dateTime={s.updatedAt}>
            {displayTime(s.updatedAt, locale)}
          </time>
        </span>
        <span className="row-meta">
          {pills?.map((pill, index) => (
            <span
              key={`${pill.label}-${index}`}
              className={'sidebar-plugin-pill is-' + (pill.tone ?? 'neutral')}
              title={pill.title ?? pill.label}
            >
              <span className="sidebar-plugin-pill-label">{pill.label}</span>
            </span>
          ))}
          {(hasActiveStatus || hasWaiting) && (
            <ActivityBadge locale={locale} activity={projectedActivity} compact simplifyWaiting />
          )}
          {s.provider && s.provider !== 'native' && (
            <span className="provider-pill">{providerLabels?.get(s.provider) ?? s.provider}</span>
          )}
          {s.device && (
            <>
              <DeviceBadge locale={locale} device={s.device} />
              <span className="meta-sep" aria-hidden="true">
                ·
              </span>
            </>
          )}
          {s.cwd ? (
            <span className="row-project" title={s.cwd}>
              {basenameOf(s.cwd)}
            </span>
          ) : (
            <span>{agentName(s.agent, s.agentLabel)}</span>
          )}
        </span>
        {renderSessionExtra && <span className="pier-session-extra">{renderSessionExtra(s)}</span>}
        {rowOptions.subtitle && (
          <span
            className={'row-subtitle' + (attention.has(s.id) ? ' is-attention' : '')}
            title={rowOptions.subtitleTitle ?? rowOptions.subtitle}
          >
            {rowOptions.subtitle}
          </span>
        )}
      </button>
      {(hasPrimaryDismiss || showQuickAction || hasMenu) && (
        <div className={'session-row-actions' + (isMenuOpenHere ? ' is-open' : '')}>
          {rowAction ? (
            <button
              type="button"
              className="session-dismiss-btn"
              aria-label={rowAction.label}
              title={rowAction.title ?? rowAction.label}
              data-testid={rowAction.testId ?? 'session-dismiss-btn'}
              onClick={(event) => {
                event.stopPropagation();
                rowAction.onClick();
              }}
            >
              <Icon name={rowAction.icon ?? 'close'} size={12} />
            </button>
          ) : canDismiss ? (
            <button
              type="button"
              className="session-dismiss-btn"
              aria-label={isEn ? 'Dismiss failed alert' : '清理失败状态'}
              title={
                isEn
                  ? 'Ignore this failed alert and remove from Attention'
                  : '清理该失败状态，从待介入移除'
              }
              data-testid="session-dismiss-btn"
              onClick={(event) => {
                event.stopPropagation();
                onDismissAttention([s]);
              }}
            >
              <Icon name="close" size={12} />
            </button>
          ) : (
            showQuickAction &&
            quickAction && (
              <button
                type="button"
                className="session-action-btn session-quick-action-btn"
                disabled={isArchiving}
                aria-label={quickAction.label}
                title={quickAction.title ?? quickAction.label}
                data-testid={quickAction.testId ?? 'session-quick-action-btn'}
                onClick={(event) => {
                  event.stopPropagation();
                  quickAction.onClick();
                }}
              >
                <Icon name={quickAction.icon ?? 'archive'} size={12} />
              </button>
            )
          )}
          {hasMenu && (
            <button
              type="button"
              className={'session-action-btn session-menu-btn' + (isMenuOpenHere ? ' is-open' : '')}
              aria-label={isEn ? 'Session actions' : '更多会话操作'}
              title={isEn ? 'More actions' : '更多操作'}
              aria-haspopup="menu"
              aria-expanded={isMenuOpenHere}
              data-testid="session-menu-btn"
              onClick={(event) => {
                event.stopPropagation();
                if (isMenuOpenHere) {
                  setOpenRowMenu(null);
                  return;
                }
                const items = buildMenuItems();
                if (!items.length) return;
                const rect = event.currentTarget.getBoundingClientRect();
                const itemRect =
                  event.currentTarget.closest('.session-item')?.getBoundingClientRect() ?? rect;
                openSessionMenuAt(s.id, items, rect.right - 224, itemRect.bottom + 4);
              }}
            >
              <Icon name="more" size={12} />
            </button>
          )}
        </div>
      )}
    </>
  );

  return container ? createPortal(content, container) : <li className={className}>{content}</li>;
}

export const SessionRow = memo(SessionRowImpl);

// Stable per-row options identity: catalog refetches preserve unchanged session references
// via react-query structural sharing, so a memoized host row skips unchanged sessions.
export const HostSessionRow = memo(function HostSessionRow({
  session,
  pills,
  muted,
  selected,
  menuOpen,
  context,
}: {
  session: Session;
  pills?: SidebarSessionRowOptions['pills'];
  muted?: boolean;
  selected: boolean;
  menuOpen: boolean;
  context: RowContext;
}) {
  const options = useMemo<SidebarSessionRowOptions>(
    () => ({ session, pills, ...(muted ? { muted: true } : {}) }),
    [session, pills, muted],
  );
  return <SessionRow options={options} context={context} selected={selected} menuOpen={menuOpen} />;
});
