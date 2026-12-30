import { useRef } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebSlotContexts } from '@ai-pier/core/plugin';
import { type MatterSessionRole, type MatterWorkspaceSnapshot } from '../model.ts';
import { Icon } from './Icon.tsx';
import { mc } from './i18n.ts';

export function Header({
  session,
  isEn,
  workspace: mattersWorkspace,
  open: onOpenMatter,
  create: onCreateMatter,
  assign: onAssignMatter,
  setSessionRole: onSetSessionRole,
  isRoleUpdating,
  openPromoteModal,
  quickPromote,
  isQuickPromoting,
}: PierWebSlotContexts['session.header.actions'] & {
  workspace: MatterWorkspaceSnapshot;
  open(id: string): void;
  create(): void;
  assign(sessionId: string, matterId: string | null): Promise<void>;
  setSessionRole(matterId: string, sessionId: string, role: MatterSessionRole): Promise<void>;
  isRoleUpdating(sessionId: string): boolean;
  openPromoteModal(session: Session): void;
  quickPromote(session: Session, isEn: boolean): Promise<void>;
  isQuickPromoting(sessionId: string): boolean;
}) {
  const matterMenu = useRef<HTMLDetailsElement>(null);
  const activeMatters = mattersWorkspace.matters.filter((m) => m.status === 'active');
  const links = mattersWorkspace.bindings.filter((b) => b.sessionId === session.id);
  const sessionBinding = links.find((b) => b.focused !== false);
  const multiple = links.length > 1;
  const pilot = !links.length && mattersWorkspace.unboundCoordinatorIds?.includes(session.id);
  const leadLabel = isEn ? 'Lead' : '主控';
  const linkLabel = isEn ? 'Link to Matter' : '关联事项';
  const sessionMatter = sessionBinding
    ? activeMatters.find((m) => m.id === sessionBinding.matterId)
    : undefined;
  const isCoordinator = sessionBinding?.role === 'coordinator';
  const hasExistingLead = sessionMatter
    ? mattersWorkspace.bindings.some(
        (b) =>
          b.matterId === sessionMatter.id &&
          b.role === 'coordinator' &&
          b.workState !== 'archived' &&
          b.sessionId !== session.id,
      )
    : false;
  const promoting = isQuickPromoting(session.id);
  const roleUpdating = isRoleUpdating(session.id);

  return (
    <>
      {sessionMatter && (
        <button
          type="button"
          className="matter-thread-pill"
          data-testid="thread-matter-badge"
          aria-label={
            isEn
              ? `Matter · ${sessionMatter.title}${isCoordinator ? ` (${leadLabel})` : ''}`
              : `所属事项 · ${sessionMatter.title}${isCoordinator ? `（${leadLabel}）` : ''}`
          }
          title={isEn ? `Matter · ${sessionMatter.title}` : `所属事项 · ${sessionMatter.title}`}
          onClick={() => onOpenMatter(sessionMatter.id)}
        >
          <Icon name="matter" size={12} />
          <span>{sessionMatter.title}</span>
          {isCoordinator && <em>{leadLabel}</em>}
        </button>
      )}
      <details className="head-menu matter-entry" ref={matterMenu}>
        <summary
          className="icon-button matter-entry-trigger"
          aria-label={
            pilot
              ? `${leadLabel} · ${linkLabel}`
              : isEn
                ? 'Manage matter & members'
                : '管理事项与成员'
          }
          title={pilot ? linkLabel : isEn ? 'Manage matter & members' : '管理事项与成员'}
          data-testid="thread-matter-menu"
        >
          {pilot && (
            <span className="matter-pilot-badge" data-testid="thread-pilot-badge">
              {leadLabel}
            </span>
          )}
          <Icon name="sliders" size={14} />
          <span className="matter-entry-label">{pilot ? linkLabel : mc(isEn).headerEntry}</span>
        </summary>
        <nav aria-label={isEn ? 'Matter actions' : '事项归属'}>
          {pilot && (
            <button
              type="button"
              className="is-primary"
              disabled={roleUpdating}
              onClick={() => {
                matterMenu.current!.open = false;
                openPromoteModal(session);
              }}
            >
              <small>+</small>
              <span>{isEn ? 'Create and Link a Matter…' : '新建事项并关联…'}</span>
            </button>
          )}
          {!pilot && !sessionMatter && !multiple && (
            <>
              <button
                type="button"
                className="is-primary"
                disabled={promoting}
                data-testid="thread-quick-promote-matter"
                onClick={() => {
                  matterMenu.current!.open = false;
                  void quickPromote(session, isEn);
                }}
              >
                <small>{isEn ? 'Lead' : '快升'}</small>
                <span>{isEn ? 'Promote to Matter Lead' : '一键升格为事项主控'}</span>
              </button>
              <button
                type="button"
                disabled={promoting}
                data-testid="thread-start-matter-coordinator"
                onClick={() => {
                  matterMenu.current!.open = false;
                  openPromoteModal(session);
                }}
              >
                <small>{isEn ? 'More' : '高级'}</small>
                <span>{isEn ? 'Promote with Related Sessions…' : '带关联会话与托管创建…'}</span>
              </button>
            </>
          )}
          {sessionMatter && !multiple && (
            <>
              <button
                type="button"
                disabled={roleUpdating}
                data-testid="thread-toggle-matter-role"
                onClick={() => {
                  if (roleUpdating) return;
                  matterMenu.current!.open = false;
                  void onSetSessionRole(
                    sessionMatter.id,
                    session.id,
                    isCoordinator ? 'member' : 'coordinator',
                  );
                }}
              >
                <small>{isCoordinator ? (isEn ? 'Role' : '角色') : isEn ? 'Lead' : '升格'}</small>
                <span className="matter-entry-item-copy">
                  <span className="matter-entry-item-label">
                    {isCoordinator
                      ? isEn
                        ? 'Demote from Lead'
                        : '取消主控'
                      : hasExistingLead
                        ? isEn
                          ? 'Set as Co-Lead'
                          : '设为并列主控'
                        : isEn
                          ? 'Set as Lead'
                          : '设为主控'}
                  </span>
                  {!isCoordinator && hasExistingLead && (
                    <em className="matter-entry-item-desc">
                      {isEn ? 'Work alongside current lead' : '可与现有主控并行协同'}
                    </em>
                  )}
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  matterMenu.current!.open = false;
                  onOpenMatter(sessionMatter.id);
                }}
              >
                <small>{isEn ? 'Open' : '工作台'}</small>
                <span>
                  {isEn ? `Open "${sessionMatter.title}"` : `打开「${sessionMatter.title}」`}
                </span>
              </button>
            </>
          )}
          {multiple &&
            links.map((link) => (
              <button
                type="button"
                key={link.matterId}
                onClick={() => {
                  matterMenu.current!.open = false;
                  onOpenMatter(link.matterId);
                }}
              >
                <small>
                  {link.focused === false ? (isEn ? 'Open' : '查看') : isEn ? 'Here' : '当前'}
                </small>
                <span>
                  {mattersWorkspace.matters.find((m) => m.id === link.matterId)?.title ??
                    link.matterId}
                </span>
              </button>
            ))}
          {!multiple &&
            activeMatters.map((m) => (
              <button
                type="button"
                key={m.id}
                disabled={sessionMatter?.id === m.id || (pilot && roleUpdating)}
                onClick={() => {
                  matterMenu.current!.open = false;
                  if (pilot) void onSetSessionRole(m.id, session.id, 'coordinator');
                  else void onAssignMatter(session.id, m.id);
                }}
              >
                <small>
                  {pilot
                    ? isEn
                      ? 'Link'
                      : '关联'
                    : sessionMatter?.id === m.id
                      ? isEn
                        ? 'Here'
                        : '当前'
                      : isEn
                        ? 'Move'
                        : '归入'}
                </small>
                <span>{m.title}</span>
              </button>
            ))}
          {sessionMatter && !multiple && (
            <button
              type="button"
              onClick={() => {
                matterMenu.current!.open = false;
                void onAssignMatter(session.id, null);
              }}
            >
              <small>{isEn ? 'Leave' : '移出'}</small>
              <span>{isEn ? 'Return to standalone session' : '恢复为普通独立会话'}</span>
            </button>
          )}
          {!pilot && (
            <button
              type="button"
              onClick={() => {
                matterMenu.current!.open = false;
                onCreateMatter();
              }}
            >
              <small>+</small>
              <span>{isEn ? 'New matter…' : '新建事项分组…'}</span>
            </button>
          )}
        </nav>
      </details>
    </>
  );
}
