import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Session, SessionGroup } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { AdaptiveSurface } from '../AdaptiveSurface.tsx';
import { Icon } from '../Icon.tsx';
import { useLocale } from '../i18n.tsx';
import { usePlugins } from '../plugin-host.ts';
import { pierKeys } from '../pier-cache.ts';
import { problem } from '../environment.ts';
import { SESSION_GROUPS_QUERY_KEY, formatMemberModelLabel } from './useSessionGroups.ts';

export interface SessionGroupSwitcherProps {
  client?: PierClient;
  session: Session;
  group?: SessionGroup;
  catalogSessions: readonly Session[];
  onSelectSession?(sessionId: string): void;
  onOpenAddMember?(): void;
}

export function SessionGroupSwitcher({
  client,
  session,
  group,
  catalogSessions,
  onSelectSession,
  onOpenAddMember,
}: SessionGroupSwitcherProps) {
  const { isEn } = useLocale();
  const cache = useQueryClient();
  const plugins = usePlugins();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState('');

  // Single-member or ungrouped session: hide switcher pill completely (0 noise).
  if (!group || group.memberSessionIds.length < 2) {
    return null;
  }

  const byId = new Map(catalogSessions.map((item) => [item.id, item]));
  if (!byId.has(session.id)) byId.set(session.id, session);
  const total = group.memberSessionIds.length;
  const currentIdx = Math.max(0, group.memberSessionIds.indexOf(session.id)) + 1;
  const viewingActive = group.activeSessionId === session.id;
  const pillLabel = formatMemberModelLabel(session, session.id, true);
  const close = () => {
    setAnchor(null);
    setErrorText('');
  };

  async function refreshAll(targetSessionId?: string) {
    await Promise.all([
      cache.invalidateQueries({ queryKey: SESSION_GROUPS_QUERY_KEY }),
      cache.invalidateQueries({ queryKey: pierKeys.catalog }),
      ...(targetSessionId
        ? [cache.invalidateQueries({ queryKey: pierKeys.session(targetSessionId) })]
        : []),
    ]);
  }

  async function handleSwitch(toSessionId: string) {
    if (!client || !group || busyId) return;
    setBusyId(toSessionId);
    setErrorText('');
    try {
      const res = await client.switchSessionGroup(group.groupId, {
        toSessionId,
        expectedActiveSessionId: group.activeSessionId,
        expectedRevision: group.revision,
        reason: 'user_switch',
      });
      cache.setQueryData<{ groups: SessionGroup[] }>(SESSION_GROUPS_QUERY_KEY, (prev) => {
        const existing = prev?.groups ?? [];
        return {
          groups: [res.group, ...existing.filter((item) => item.groupId !== res.group.groupId)],
        };
      });
      await refreshAll(toSessionId);
      close();
      onSelectSession?.(toSessionId);
    } catch (error) {
      setErrorText(problem(error, isEn ? 'en' : 'zh'));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDetach(memberId: string) {
    if (!client || !group || busyId) return;
    setBusyId(memberId);
    setErrorText('');
    try {
      const result = await client.detachSessionGroupMember(group.groupId, memberId, {
        expectedRevision: group.revision,
        reason: 'user_detach',
      });
      cache.setQueryData<{ groups: SessionGroup[] }>(SESSION_GROUPS_QUERY_KEY, (prev) => {
        const existing = prev?.groups ?? [];
        const rest = existing.filter((item) => item.groupId !== group.groupId);
        return { groups: result.dissolved || !result.group ? rest : [result.group, ...rest] };
      });
      await refreshAll(memberId);
      close();
      if (memberId === session.id) {
        onSelectSession?.(memberId);
      } else if (result.promotedSessionId && group.activeSessionId === memberId) {
        onSelectSession?.(result.promotedSessionId);
      }
    } catch (error) {
      setErrorText(problem(error, isEn ? 'en' : 'zh'));
    } finally {
      setBusyId(null);
    }
  }

  const menuTitle = isEn ? `Session Group (${total})` : `逻辑会话组 · ${total} 个会话`;

  return (
    <>
      <button
        type="button"
        className={`sg-pill${viewingActive ? '' : ' is-readonly'}`}
        data-testid="session-group-switcher"
        data-active={viewingActive ? 'true' : 'false'}
        aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)}
        title={
          isEn
            ? `Switch session in group (${currentIdx}/${total})`
            : `切换组内会话 (${currentIdx}/${total})`
        }
        onClick={(event) => {
          const el = event.currentTarget;
          setAnchor((prev) => (prev ? null : el));
          setErrorText('');
        }}
      >
        <span className={`sg-dot${viewingActive ? ' is-active' : ''}`} aria-hidden="true" />
        <span className="sg-pill-label">{pillLabel}</span>
        <span className="sg-pill-count">
          ({currentIdx}/{total})
        </span>
        {!viewingActive && (
          <span className="sg-pill-readonly-tag">{isEn ? 'Read-only' : '只读'}</span>
        )}
        <span className="sg-pill-chevron" aria-hidden="true">
          <Icon name="chevronDown" size={12} />
        </span>
      </button>

      <AdaptiveSurface
        anchor={anchor}
        title={menuTitle}
        testId="session-group-menu"
        onClose={close}
      >
        {anchor && (
          <div className="sg-menu" data-testid="session-group-menu-content">
            <div className="sg-menu-head">
              <span className="sg-menu-title">{menuTitle}</span>
              <span className="sg-menu-sub">
                {isEn ? 'Single active · lossless handoff' : '唯一活跃 · 无损交接'}
              </span>
            </div>

            {errorText && (
              <p className="sg-error" role="alert">
                {errorText}
              </p>
            )}

            <div className="sg-menu-list" role="list">
              {group.members.map((member) => {
                const memberSession = byId.get(member.sessionId);
                const isActive = group.activeSessionId === member.sessionId;
                const isViewing = session.id === member.sessionId;
                const label = formatMemberModelLabel(memberSession, member.sessionId, false);
                const pluginBadge = plugins.sessionGroupMemberBadge?.({
                  groupId: group.groupId,
                  sessionId: member.sessionId,
                  isActive,
                  isEn,
                });
                const isBusy = busyId === member.sessionId;
                return (
                  <div
                    key={member.sessionId}
                    role="listitem"
                    className={`sg-member-row${isViewing ? ' is-viewing' : ''}`}
                    data-testid={`session-group-member-${member.sessionId}`}
                    data-active={isActive ? 'true' : 'false'}
                  >
                    <div className="sg-member-top">
                      <span
                        className={`sg-dot${isActive ? ' is-active' : ''}`}
                        aria-hidden="true"
                      />
                      <span className="sg-member-name" title={label}>
                        {label}
                      </span>
                      {pluginBadge && (
                        <span
                          className="sg-member-badge"
                          data-tone={pluginBadge.tone ?? 'neutral'}
                          data-testid={`session-group-plugin-badge-${member.sessionId}`}
                        >
                          {pluginBadge.label}
                        </span>
                      )}
                      {isActive && (
                        <span className="sg-member-badge" data-tone="active">
                          {isEn ? 'Active' : '当前活跃'}
                        </span>
                      )}
                    </div>

                    <div className="sg-member-actions">
                      {isActive ? (
                        !isViewing && (
                          <button
                            type="button"
                            className="sg-btn"
                            data-testid={`session-group-view-${member.sessionId}`}
                            onClick={() => {
                              close();
                              onSelectSession?.(member.sessionId);
                            }}
                          >
                            {isEn ? 'Open active' : '切回查看'}
                          </button>
                        )
                      ) : (
                        <>
                          <button
                            type="button"
                            className="sg-btn"
                            disabled={Boolean(busyId)}
                            data-testid={`session-group-view-${member.sessionId}`}
                            onClick={() => {
                              close();
                              onSelectSession?.(member.sessionId);
                            }}
                          >
                            {isEn ? 'View read-only' : '只读查看'}
                          </button>
                          <button
                            type="button"
                            className="sg-btn sg-btn-primary"
                            disabled={Boolean(busyId)}
                            data-testid={`session-group-switch-${member.sessionId}`}
                            onClick={() => void handleSwitch(member.sessionId)}
                          >
                            {isBusy
                              ? isEn
                                ? 'Switching…'
                                : '交接中…'
                              : isEn
                                ? 'Hand off & switch'
                                : '无损交接切换'}
                          </button>
                        </>
                      )}

                      <button
                        type="button"
                        className="sg-btn sg-btn-ghost"
                        disabled={Boolean(busyId)}
                        data-testid={`session-group-detach-${member.sessionId}`}
                        title={isEn ? 'Detach as standalone session' : '拆出独立会话'}
                        onClick={() => void handleDetach(member.sessionId)}
                      >
                        {isEn ? 'Detach' : '拆出独立会话'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {onOpenAddMember && (
              <div className="sg-menu-footer">
                <button
                  type="button"
                  className="sg-add-trigger"
                  data-testid="session-group-add-member"
                  onClick={() => {
                    close();
                    onOpenAddMember();
                  }}
                >
                  <Icon name="plus" size={14} />
                  {isEn ? 'Add another Harness / model session' : '添加其他 Harness / 模型会话'}
                </button>
              </div>
            )}
          </div>
        )}
      </AdaptiveSurface>
    </>
  );
}
