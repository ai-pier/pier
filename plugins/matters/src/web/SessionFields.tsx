import { useRef } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebSlotContexts } from '@ai-pier/core/plugin';
import { type MatterWorkspaceSnapshot } from '../model.ts';
import { Icon } from './Icon.tsx';
import { mc } from './i18n.ts';

export function Header({
  session,
  isEn,
  workspace: mattersWorkspace,
  open: onOpenMatter,
  create: onCreateMatter,
  assign: onAssignMatter,
  openPromoteModal,
}: PierWebSlotContexts['session.header.actions'] & {
  workspace: MatterWorkspaceSnapshot;
  open(id: string): void;
  create(): void;
  assign(sessionId: string, matterId: string | null): Promise<void>;
  openPromoteModal(session: Session): void;
}) {
  const matterMenu = useRef<HTMLDetailsElement>(null);
  const activeMatters = mattersWorkspace.matters.filter((m) => m.status === 'active');
  const sessionBinding = session
    ? mattersWorkspace.bindings.find((b) => b.sessionId === session.id)
    : undefined;
  const sessionMatter = sessionBinding
    ? activeMatters.find((m) => m.id === sessionBinding.matterId)
    : undefined;
  return (
    <>
      {sessionMatter && (
        <button
          type="button"
          className="matter-thread-pill"
          data-testid="thread-matter-badge"
          title={isEn ? `Open matter ${sessionMatter.title}` : `打开事项「${sessionMatter.title}」`}
          onClick={() => onOpenMatter(sessionMatter.id)}
        >
          <Icon name="folder" size={11} />
          <span>{sessionMatter.title}</span>
          {sessionBinding?.role === 'coordinator' && <em>{isEn ? 'Lead' : '主控'}</em>}
        </button>
      )}
      <details className="head-menu matter-entry" ref={matterMenu}>
        <summary
          className="icon-button matter-entry-trigger"
          aria-label={isEn ? 'Matter & membership' : '事项与归属管理'}
          title={mc(isEn).headerEntryTitle}
          data-testid="thread-matter-menu"
        >
          <Icon name="folder" size={15} />
          <span className="matter-entry-label">{mc(isEn).headerEntry}</span>
        </summary>
        <nav aria-label={isEn ? 'Matter actions' : '事项归属'}>
          {!sessionMatter && (
            <button
              type="button"
              data-testid="thread-start-matter-coordinator"
              onClick={() => {
                matterMenu.current!.open = false;
                openPromoteModal(session);
              }}
            >
              <small>{isEn ? 'Lead' : '升格'}</small>
              <span>{isEn ? 'Start Matter as Coordinator' : '以此会话为主控新建事项'}</span>
            </button>
          )}
          {sessionMatter && (
            <button
              type="button"
              onClick={() => {
                matterMenu.current!.open = false;
                onOpenMatter(sessionMatter.id);
              }}
            >
              <small>工作台</small>
              <span>打开「{sessionMatter.title}」</span>
            </button>
          )}
          {activeMatters.map((m) => (
            <button
              type="button"
              key={m.id}
              disabled={sessionMatter?.id === m.id}
              onClick={() => {
                matterMenu.current!.open = false;
                onAssignMatter(session.id, m.id);
              }}
            >
              <small>{sessionMatter?.id === m.id ? '当前' : '归入'}</small>
              <span>{m.title}</span>
            </button>
          ))}
          {sessionMatter && (
            <button
              type="button"
              onClick={() => {
                matterMenu.current!.open = false;
                onAssignMatter(session.id, null);
              }}
            >
              <small>移出</small>
              <span>恢复为普通独立会话</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              matterMenu.current!.open = false;
              onCreateMatter();
            }}
          >
            <small>+</small>
            <span>新建事项分组…</span>
          </button>
        </nav>
      </details>
    </>
  );
}
