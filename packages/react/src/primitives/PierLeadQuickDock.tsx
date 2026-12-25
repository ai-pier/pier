import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import {
  deriveLeadRoster,
  formatHudCountdown,
  type HudEventStreamSource,
  type HudLeadPredicate,
  type HudOnEvent,
  type HudSessionClient,
  type HudSessionEntry,
  type HudSessionStatus,
  type HudStatusCounts,
  type QuotaOverviewController,
  type SessionHudController,
} from '@ai-pier/sdk';
import type { PierConnectionProps, PierLocale } from './shared.ts';
import { usePierLeadRoster } from './usePierHud.ts';

export interface PierLeadQuickDockItemContext {
  entry: HudSessionEntry;
  selected: boolean;
  select: () => void;
  markRead: () => void;
}

export interface PierLeadQuickDockProps extends PierConnectionProps<HudSessionClient> {
  /** Pre-computed HUD entries (bypasses internal polling when supplied). */
  entries?: readonly HudSessionEntry[];
  /** Optional explicit counts paired with `entries`. */
  counts?: HudStatusCounts;
  /** Shared SDK controller (alternative to `entries` or `client`). */
  controller?: SessionHudController;
  eventStream?: HudEventStreamSource;
  onEvent?: HudOnEvent;
  quota?: Pick<QuotaOverviewController, 'getSnapshot' | 'subscribe'>;
  localDeviceId?: string;
  selectedSessionId?: string;
  isLead?: HudLeadPredicate;
  leadIds?: ReadonlySet<string> | readonly string[];
  onlyLeads?: boolean;
  defaultOnlyLeads?: boolean;
  onOnlyLeadsChange?: (onlyLeads: boolean) => void;
  onSelectSession?: (sessionId: string, entry: HudSessionEntry) => void;
  onMarkRead?: (sessionId: string, entry: HudSessionEntry) => void | Promise<unknown>;
  onMarkAllRead?: (unreadIds: readonly string[]) => void | Promise<unknown>;
  onError?: (error: Error) => void;
  renderItem?: (context: PierLeadQuickDockItemContext) => ReactNode;
  renderEmpty?: () => ReactNode;
  locale?: PierLocale;
  className?: string;
  style?: CSSProperties;
}

function statusLabel(status: HudSessionStatus, locale: PierLocale): string {
  const isEn = locale === 'en';
  switch (status) {
    case 'waiting':
      return isEn ? 'Needs decision' : '待拍板';
    case 'unread':
      return isEn ? 'Unread' : '好了未读';
    case 'working':
      return isEn ? 'Working' : '干活中';
    case 'cooldown':
      return isEn ? 'Cooldown' : '冷却';
    case 'idle':
      return isEn ? 'Idle' : '待命';
  }
}

function sessionDisplayTitle(entry: HudSessionEntry): string {
  return entry.session.customTitle?.trim() || entry.session.title || entry.id;
}

/**
 * Themeable quick dock for lead/session triage: displays priority-sorted sessions
 * (`waiting → unread → working → cooldown → idle`), summary counters, mark-all-read,
 * and leads-only toggle. Scrolls horizontally on narrow viewports with zero overflow.
 */
export function PierLeadQuickDock({
  entries: externalEntries,
  counts: externalCounts,
  controller,
  client,
  eventStream,
  onEvent,
  quota,
  localDeviceId,
  hubOrigin,
  token,
  fetch: customFetch,
  selectedSessionId,
  isLead,
  leadIds,
  onlyLeads: controlledOnlyLeads,
  defaultOnlyLeads = false,
  onOnlyLeadsChange,
  onSelectSession,
  onMarkRead,
  onMarkAllRead,
  onError,
  renderItem,
  renderEmpty,
  theme,
  locale = 'zh',
  className,
  style,
}: PierLeadQuickDockProps) {
  const hasExternalEntries = externalEntries !== undefined;
  const [localOnlyLeads, setLocalOnlyLeads] = useState(defaultOnlyLeads);
  const effectiveOnlyLeads = controlledOnlyLeads ?? localOnlyLeads;

  const hookRoster = usePierLeadRoster({
    controller,
    client,
    eventStream,
    onEvent,
    quota,
    localDeviceId,
    hubOrigin,
    token,
    fetch: customFetch,
    isLead,
    leadIds,
    onlyLeads: effectiveOnlyLeads,
    onOnlyLeadsChange,
    onError,
    enabled: !hasExternalEntries,
  });

  const externalRoster = useMemo(
    () =>
      hasExternalEntries
        ? deriveLeadRoster(externalEntries, {
            isLead,
            leadIds,
            onlyLeads: effectiveOnlyLeads,
          })
        : undefined,
    [hasExternalEntries, externalEntries, isLead, leadIds, effectiveOnlyLeads],
  );

  const entries = externalRoster ? externalRoster.entries : hookRoster.entries;
  const counts = externalCounts ?? (externalRoster ? externalRoster.counts : hookRoster.counts);
  const unreadIds = externalRoster ? externalRoster.unreadIds : hookRoster.unreadIds;

  const toggleOnlyLeads = () => {
    const next = !effectiveOnlyLeads;
    if (controlledOnlyLeads === undefined) setLocalOnlyLeads(next);
    onOnlyLeadsChange?.(next);
  };

  const handleMarkRead = (entry: HudSessionEntry) => {
    if (onMarkRead) {
      void onMarkRead(entry.id, entry);
      return;
    }
    if (!hasExternalEntries) {
      void hookRoster.markRead(entry.id).catch(() => {});
    }
  };

  const handleMarkAllRead = () => {
    if (!unreadIds.length) return;
    if (onMarkAllRead) {
      void onMarkAllRead(unreadIds);
      return;
    }
    if (!hasExternalEntries) {
      void hookRoster.markAllRead(unreadIds).catch(() => {});
    }
  };

  const isEn = locale === 'en';
  const now = Date.now();

  return (
    <section
      data-pier-hud=""
      data-pier-ui=""
      data-pier-theme={theme}
      aria-label={isEn ? 'Session quick dock' : '会话快捷停靠栏'}
      className={['pier-hud-dock', className ?? ''].filter(Boolean).join(' ')}
      style={style}
    >
      <div className="pier-hud-dock-bar">
        <div className="pier-hud-dock-stats">
          <span className="pier-hud-badge" data-status="idle">
            {isEn ? `Total ${counts.total}` : `主控 ${counts.total}`}
          </span>
          <span className="pier-hud-badge" data-status="waiting">
            <span className="pier-hud-dot" data-status="waiting" />
            {statusLabel('waiting', locale)} {counts.waiting}
          </span>
          <span className="pier-hud-badge" data-status="working">
            <span className="pier-hud-dot" data-status="working" />
            {statusLabel('working', locale)} {counts.working}
          </span>
          <span className="pier-hud-badge" data-status="unread">
            <span className="pier-hud-dot" data-status="unread" />
            {statusLabel('unread', locale)} {counts.unread}
          </span>
        </div>

        <div className="pier-hud-dock-actions">
          <button
            type="button"
            className={['pier-hud-btn', effectiveOnlyLeads ? 'is-active' : '']
              .filter(Boolean)
              .join(' ')}
            aria-pressed={effectiveOnlyLeads}
            onClick={toggleOnlyLeads}
          >
            {isEn ? 'Leads only' : '仅看主控'}
          </button>
          <button
            type="button"
            className="pier-hud-btn"
            disabled={unreadIds.length === 0}
            onClick={handleMarkAllRead}
          >
            {isEn ? 'Mark all read' : '全部已读'}
          </button>
        </div>
      </div>

      {entries.length === 0 ? (
        renderEmpty ? (
          renderEmpty()
        ) : (
          <div className="pier-hud-dock-empty">{isEn ? 'No active sessions' : '暂无活跃会话'}</div>
        )
      ) : (
        <div className="pier-hud-dock-list" role="list">
          {entries.map((entry) => {
            const selected = entry.id === selectedSessionId;
            const select = () => {
              if (entry.status === 'unread') handleMarkRead(entry);
              onSelectSession?.(entry.id, entry);
            };
            const markRead = () => handleMarkRead(entry);
            if (renderItem) {
              return (
                <div key={entry.id} role="listitem">
                  {renderItem({ entry, selected, select, markRead })}
                </div>
              );
            }
            const cooldownText = entry.cooldown?.until
              ? formatHudCountdown(Math.max(0, Date.parse(entry.cooldown.until) - now), locale)
              : undefined;
            return (
              <button
                key={entry.id}
                type="button"
                role="listitem"
                data-status={entry.status}
                className={['pier-hud-dock-item', selected ? 'is-selected' : '']
                  .filter(Boolean)
                  .join(' ')}
                onClick={select}
              >
                <span className="pier-hud-dot" data-status={entry.status} />
                <span className="pier-hud-dock-item-body">
                  <span className="pier-hud-dock-item-title">{sessionDisplayTitle(entry)}</span>
                  <span className="pier-hud-dock-item-meta">
                    <span>{statusLabel(entry.status, locale)}</span>
                    {cooldownText ? <span>· {cooldownText}</span> : null}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
