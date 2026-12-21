import { useRef } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebSlotContexts } from '@ai-pier/core/plugin';
import {
  type CreateMatterContext,
  type MatterSessionRole,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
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

export function Fields({
  workspace,
  busy,
  pluginData,
  setPluginData,
  enableMcp,
}: PierWebSlotContexts['new-session.fields'] & { workspace: MatterWorkspaceSnapshot }) {
  const context = pluginData.matters as CreateMatterContext | undefined;
  const matterId = context?.matterId ?? '';
  const matterRole = context?.role ?? 'coordinator';
  const setMatterId = (id: string) =>
    setPluginData(id ? { matterId: id, role: matterRole, contextMode: 'collaborate' } : undefined);
  const setMatterRole = (role: MatterSessionRole) => setPluginData({ ...context, role });
  const activeMatters = workspace.matters.filter((m) => m.status === 'active');
  const selectedMatter = activeMatters.find((m) => m.id === matterId);
  const memberCountByMatter = new Map<string, number>();
  for (const b of workspace.bindings) {
    memberCountByMatter.set(b.matterId, (memberCountByMatter.get(b.matterId) ?? 0) + 1);
  }
  const matterOptions = [
    {
      value: '',
      label: '独立会话',
      description: '不归属具体事项，作为普通独立会话运行',
      group: '默认模式',
    },
    ...activeMatters.map((m) => {
      const count = memberCountByMatter.get(m.id) ?? 0;
      return {
        value: m.id,
        label: m.title,
        description: m.summary || undefined,
        badge: count > 0 ? `${count} 会话` : '进行中',
        group: '进行中的事项',
      };
    }),
  ];
  const roleOptions = [
    {
      value: 'coordinator',
      label: '主控会话',
      description: '统筹规划、拆解子任务并验收进展',
      badge: 'Leader',
    },
    {
      value: 'member',
      label: '协作子会话',
      description: '执行具体子任务并同步进展给主控',
    },
  ];
  return (
    <>
      {activeMatters.length > 0 && (
        <div
          className="launch-matter-row"
          data-testid="new-session-matter-row"
          data-pier-env-summary={selectedMatter ? selectedMatter.title : '独立会话'}
          data-pier-env-tone={selectedMatter ? 'bound' : 'standalone'}
        >
          <div className="launch-matter-select">
            <PierSelect
              ariaLabel="所属事项"
              title="选择关联事项"
              testId="new-session-matter-select"
              leading={<Icon name="layers" size={14} />}
              className="launch-matter-select-trigger"
              value={matterId}
              disabled={busy}
              options={matterOptions}
              onChange={(next) => {
                setMatterId(next);
                if (next) enableMcp();
              }}
            />
          </div>
          {selectedMatter && (
            <div className="launch-matter-select is-role">
              <PierSelect
                ariaLabel="事项角色"
                title="选择事项角色"
                testId="new-session-matter-role-select"
                className="launch-matter-select-trigger"
                value={matterRole}
                disabled={busy}
                options={roleOptions}
                onChange={(next) => setMatterRole(next as MatterSessionRole)}
              />
            </div>
          )}
          {selectedMatter && (
            <small className="launch-matter-hint">仅此事项会话可按需拉取共享记忆</small>
          )}
        </div>
      )}
    </>
  );
}
