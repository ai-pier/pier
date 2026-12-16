import { useLayoutEffect, useMemo, useState, useRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type { Session } from '@ai-pier/core';
import type {
  PierWebPluginHost,
  MentionRank,
  PierWebSlotContexts,
  PierWebSlot,
  SidebarSessionPill,
  SidebarSessionRowHandle,
} from '@ai-pier/core/plugin';
import {
  parseMatterEnvelope,
  parseMatterCallbackEnvelope,
  type CreateMatterContext,
  type DelegationStatus,
  type Matter,
  type MatterDelegation,
  type MatterSessionBinding,
  type MatterSessionRole,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { MattersClient } from '../client.ts';
import { MatterDrawer } from './MatterDrawer.tsx';
import { Icon } from './Icon.tsx';

const delegationShortLabel: Record<DelegationStatus, { zh: string; en: string }> = {
  active: { zh: '托管中', en: 'Active' },
  reviewing: { zh: '待验收', en: 'Review' },
  'waiting-approval': { zh: '待审批', en: 'Approval' },
  'needs-human': { zh: '待介入', en: 'Escalated' },
  'paused-by-human': { zh: '人工接管', en: 'Paused' },
  completed: { zh: '已完成', en: 'Done' },
  cancelled: { zh: '已取消', en: 'Cancelled' },
};

function delegationPillTone(status: DelegationStatus): SidebarSessionPill['tone'] {
  if (status === 'active') return 'active';
  if (status === 'reviewing' || status === 'waiting-approval') return 'warning';
  if (status === 'needs-human') return 'danger';
  if (status === 'completed' || status === 'cancelled') return 'muted';
  return 'neutral';
}

function HostSessionRow({
  session,
  pills,
  indent,
  mountSessionRow,
}: {
  session: Session;
  pills?: readonly SidebarSessionPill[];
  indent?: number;
  mountSessionRow: PierWebSlotContexts['sidebar.top']['mountSessionRow'];
}) {
  const ref = useRef<HTMLLIElement>(null);
  const handleRef = useRef<SidebarSessionRowHandle | undefined>(undefined);
  const pillSig = pills?.map((p) => `${p.label}:${p.tone ?? ''}`).join('|') ?? '';
  const lastSigRef = useRef<string>('');
  const lastSessionRef = useRef<Session | undefined>(undefined);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handle = mountSessionRow(el, { session, pills, indent });
    handleRef.current = handle;
    lastSessionRef.current = session;
    lastSigRef.current = `${indent ?? 0}#${pillSig}`;
    return () => {
      handle.dispose();
      handleRef.current = undefined;
    };
  }, [mountSessionRow]);
  useLayoutEffect(() => {
    const sig = `${indent ?? 0}#${pillSig}`;
    if (lastSessionRef.current === session && lastSigRef.current === sig) return;
    lastSessionRef.current = session;
    lastSigRef.current = sig;
    handleRef.current?.update({ session, pills, indent });
  }, [session, indent, pillSig, pills]);
  return <li ref={ref} className="session-item" />;
}
function model(mattersWorkspace: MatterWorkspaceSnapshot) {
  const activeMatters = (mattersWorkspace?.matters ?? []).filter((m) => m.status === 'active');
  const matterById = new Map<string, Matter>(activeMatters.map((m) => [m.id, m]));
  const childrenByParent = new Map<string, Matter[]>();
  for (const m of activeMatters) {
    const parentKey = m.parentId && matterById.has(m.parentId) ? m.parentId : '__root__';
    const list = childrenByParent.get(parentKey) ?? [];
    list.push(m);
    childrenByParent.set(parentKey, list);
  }
  const bindingBySession = new Map<string, MatterSessionBinding>();
  const bindingsByMatter = new Map<string, MatterSessionBinding[]>();
  for (const b of mattersWorkspace?.bindings ?? []) {
    if (!matterById.has(b.matterId)) continue;
    bindingBySession.set(b.sessionId, b);
    const list = bindingsByMatter.get(b.matterId) ?? [];
    list.push(b);
    bindingsByMatter.set(b.matterId, list);
  }
  const liveDelegations = (mattersWorkspace?.delegations ?? []).filter(
    (d) => d.status !== 'cancelled',
  );
  const needsHumanSessionIds = new Set<string>();
  const delegationsBySupervisor = new Map<string, MatterDelegation[]>();
  const delegationByChild = new Map<string, MatterDelegation>();
  for (const d of liveDelegations) {
    if (d.status === 'needs-human') {
      needsHumanSessionIds.add(d.childSessionId);
      needsHumanSessionIds.add(d.supervisorSessionId);
    }
    const list = delegationsBySupervisor.get(d.supervisorSessionId) ?? [];
    list.push(d);
    delegationsBySupervisor.set(d.supervisorSessionId, list);
    if (!delegationByChild.has(d.childSessionId) || d.status !== 'completed') {
      delegationByChild.set(d.childSessionId, d);
    }
  }
  return {
    activeMatters,
    matterById,
    childrenByParent,
    bindingBySession,
    bindingsByMatter,
    needsHumanSessionIds,
    delegationsBySupervisor,
    delegationByChild,
  };
}

function resolveMatterScope(
  workspace: MatterWorkspaceSnapshot | undefined,
  currentMatterId: string | undefined,
  excludeSessionId: string | undefined,
) {
  const matterById = new Map((workspace?.matters ?? []).map((m) => [m.id, m]));
  const bindingBySession = new Map((workspace?.bindings ?? []).map((b) => [b.sessionId, b]));
  const anchorMatterId =
    currentMatterId ||
    (excludeSessionId ? bindingBySession.get(excludeSessionId)?.matterId : undefined);
  const treeMatterIds = new Set<string>();
  if (anchorMatterId && matterById.has(anchorMatterId)) {
    // Walk up to root of this matter tree, then collect the whole tree.
    let rootId = anchorMatterId;
    const seen = new Set<string>([rootId]);
    while (true) {
      const parentId = matterById.get(rootId)?.parentId;
      if (!parentId || !matterById.has(parentId) || seen.has(parentId)) break;
      seen.add(parentId);
      rootId = parentId;
    }
    const childrenByParent = new Map<string, string[]>();
    for (const m of matterById.values()) {
      if (!m.parentId) continue;
      const list = childrenByParent.get(m.parentId) ?? [];
      list.push(m.id);
      childrenByParent.set(m.parentId, list);
    }
    const queue = [rootId];
    while (queue.length) {
      const cur = queue.shift()!;
      if (treeMatterIds.has(cur)) continue;
      treeMatterIds.add(cur);
      for (const child of childrenByParent.get(cur) ?? []) queue.push(child);
    }
  }
  return { matterById, bindingBySession, anchorMatterId, treeMatterIds };
}

export function register(host: PierWebPluginHost) {
  const client = new MattersClient({ requestJson: host.request });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const workspaceQuery = new QueryObserver(cache, {
    queryKey: ['matters-workspace'],
    queryFn: ({ signal }) => client.mattersWorkspace({ signal }),
  });
  let workspace: MatterWorkspaceSnapshot | undefined;
  let active = '';
  let parent: string | null = null;
  let error = false;
  let revision = host.getState().catalogRevision;
  function open(id: string) {
    active = id;
    host.invalidate();
  }
  function create(parentId: string | null = null) {
    parent = parentId;
    open('__create__');
  }
  function createSession(matterId: string, role: MatterSessionRole) {
    open('');
    host.openNewSession({
      enableMcp: true,
      pluginData: { matters: { matterId, role, contextMode: 'collaborate' } },
    });
  }
  function refresh() {
    void cache.invalidateQueries({ queryKey: ['matters-workspace'] });
    void cache.invalidateQueries({ queryKey: ['matter-detail'] });
  }
  async function assign(sessionId: string, matterId: string | null) {
    try {
      if (matterId)
        await client.assignSessionMatter(matterId, {
          sessionId,
          role: 'member',
          contextMode: 'organize',
        });
      else await client.unassignSessionMatter(sessionId);
      refresh();
    } catch {
      error = true;
      host.invalidate();
    }
  }
  host.subscribe(() => {
    const next = host.getState().catalogRevision;
    if (next !== revision) {
      revision = next;
      refresh();
    }
  });
  host.registerBubbleTransformer((text) => {
    const callback = parseMatterCallbackEnvelope(text);
    if (callback.isCallback)
      return {
        text: '',
        pills: [
          { label: '事项自动回调 · ' + callback.items.length + ' 条下级进展' },
          ...callback.items.map((item) => ({
            label:
              (item.childTitle || item.childSessionId) +
              ' · ' +
              item.status +
              (item.rounds ? ' (' + item.rounds + ')' : ''),
            title: item.matterTitle,
            sessionId: item.childSessionId,
          })),
        ],
      };
    const parsed = parseMatterEnvelope(text);
    const m = parsed.matter;
    return {
      text: parsed.text,
      pills: m
        ? [
            {
              label: '事项 · ' + m.matterTitle + (m.role === 'coordinator' ? ' · 主控' : ''),
              title: m.path ?? m.matterTitle,
            },
          ]
        : [],
    };
  });
  host.registerMentionRanker(({ pluginData, excludeSessionId, isEn }) => {
    const scope = resolveMatterScope(
      workspace,
      (pluginData?.matters as CreateMatterContext | undefined)?.matterId,
      excludeSessionId,
    );
    const ranks = new Map<string, MentionRank>();
    for (const [id, binding] of scope.bindingBySession) {
      const title = scope.matterById.get(binding.matterId)?.title;
      if (!title) continue;
      const same = binding.matterId === scope.anchorMatterId;
      ranks.set(id, {
        score: same ? 120 : scope.treeMatterIds.has(binding.matterId) ? 75 : 0,
        highlight: same,
        search: title,
        label:
          (same ? (isEn ? 'Same Matter' : '同事项') : title) +
          (binding.role === 'coordinator' ? (isEn ? ' · Lead' : ' · 主控') : ''),
      });
    }
    return ranks;
  });
  host.registerSidebarPartitioner(() => {
    if (!workspace) return { hiddenSessionIds: [] };
    const m = model(workspace);
    return {
      hiddenSessionIds: m.bindingBySession.keys(),
      attentionSessionIds: m.needsHumanSessionIds,
      hasGroups: m.activeMatters.length > 0,
      searchLabels: new Map(
        [...m.bindingBySession].map(([id, b]) => [id, m.matterById.get(b.matterId)!.title]),
      ),
    };
  });
  function mount<K extends PierWebSlot>(
    name: K,
    render: (context: PierWebSlotContexts[K]) => ReactNode,
  ) {
    host.registerSlot(name, (container, context) => {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Plugin render failed', name),
      });
      function update(next: PierWebSlotContexts[K]) {
        root.render(<QueryClientProvider client={cache}>{render(next)}</QueryClientProvider>);
      }
      update(context);
      return {
        update,
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    });
  }
  mount('sidebar.top', (ctx) => (workspace ? <Tree {...ctx} /> : null));
  mount('session.header.actions', (ctx) => (workspace ? <Header {...ctx} /> : null));
  mount('new-session.fields', (ctx) => (workspace ? <Fields {...ctx} /> : null));
  mount('overlay', () => (
    <>
      {error && (
        <div role="alert">
          事项操作失败
          <button
            onClick={() => {
              error = false;
              host.invalidate();
            }}
          >
            关闭
          </button>
        </div>
      )}
      {active && workspace && (
        <MatterDrawer
          key={active}
          client={client}
          workspace={workspace}
          sessions={host.getState().sessions}
          matterId={active}
          createParentId={parent}
          onClose={() => open('')}
          onSelectMatter={open}
          onPickSession={(id) => {
            open('');
            host.selectSession(id);
          }}
          onCreateSessionInMatter={createSession}
        />
      )}
    </>
  ));
  const unsubscribe = workspaceQuery.subscribe((result) => {
    if (result.isError) error = true;
    workspace = result.data;
    host.invalidate();
  });
  return () => {
    unsubscribe();
    cache.clear();
  };
  function Tree({
    sessions: filtered,
    triage,
    isEn,
    hasActiveFilter,
    search,
    grouped,
    mountSessionRow,
  }: PierWebSlotContexts['sidebar.top']) {
    const matterModel = model(workspace!);
    const onCreateInMatter = createSession;
    const onCreateMatter = create;
    const onOpenMatter = open;
    const [collapsedMatters, setCollapsedMatters] = useState<Record<string, boolean>>({});
    const filteredById = useMemo(() => new Map(filtered.map((s) => [s.id, s])), [filtered]);
    function renderSessionItem(
      s: Session,
      extra?: {
        role?: MatterSessionRole;
        delegation?: MatterDelegation;
        indent?: number;
      },
    ) {
      const del = extra?.delegation ?? matterModel.delegationByChild.get(s.id);
      const delLabel = del ? delegationShortLabel[del.status][isEn ? 'en' : 'zh'] : undefined;
      const pills: SidebarSessionPill[] = [];
      if (extra?.role === 'coordinator') {
        pills.push({ label: isEn ? 'Lead' : '主控', tone: 'neutral' });
      }
      if (del && del.status !== 'completed' && delLabel) {
        pills.push({ label: delLabel, tone: delegationPillTone(del.status) });
      }
      return (
        <HostSessionRow
          key={s.id}
          session={s}
          pills={pills.length ? pills : undefined}
          indent={extra?.indent}
          mountSessionRow={mountSessionRow}
        />
      );
    }
    function countMatterSubtree(
      matterId: string,
      seen = new Set<string>(),
    ): {
      sessions: number;
      needsHuman: number;
      matchesSearch: boolean;
    } {
      if (seen.has(matterId)) return { sessions: 0, needsHuman: 0, matchesSearch: false };
      seen.add(matterId);
      const matter = matterModel.matterById.get(matterId);
      const needle = search.trim().toLowerCase();
      let matchesSearch = !needle || (matter?.title.toLowerCase().includes(needle) ?? false);
      let sessionCount = 0;
      let needsHuman = 0;
      for (const b of matterModel.bindingsByMatter.get(matterId) ?? []) {
        if (filteredById.has(b.sessionId)) {
          sessionCount += 1;
          if (matterModel.needsHumanSessionIds.has(b.sessionId)) needsHuman += 1;
        }
      }
      for (const child of matterModel.childrenByParent.get(matterId) ?? []) {
        const sub = countMatterSubtree(child.id, seen);
        sessionCount += sub.sessions;
        needsHuman += sub.needsHuman;
        if (sub.matchesSearch) matchesSearch = true;
      }
      return { sessions: sessionCount, needsHuman, matchesSearch };
    }

    function renderMatterNode(
      matter: Matter,
      depth: number,
      visitedMatters = new Set<string>(),
    ): ReactNode {
      if (visitedMatters.has(matter.id)) return null;
      const nextVisited = new Set(visitedMatters);
      nextVisited.add(matter.id);

      const stats = countMatterSubtree(matter.id);
      if (
        hasActiveFilter &&
        stats.sessions === 0 &&
        !(search.trim() && stats.matchesSearch && triage === 'all')
      ) {
        return null;
      }

      const collapsed = !!collapsedMatters[matter.id];
      const bindings = matterModel.bindingsByMatter.get(matter.id) ?? [];
      const visibleBindings = bindings.filter((b) => filteredById.has(b.sessionId));
      const visibleIds = new Set(visibleBindings.map((b) => b.sessionId));
      const bindingMap = new Map(visibleBindings.map((b) => [b.sessionId, b]));

      // Indent delegated children under their supervisor inside this Matter (cycle-guarded).
      const delegatedChildInMatter = new Set<string>();
      const childrenBySup = new Map<
        string,
        Array<{ session: Session; delegation: MatterDelegation }>
      >();
      for (const b of visibleBindings) {
        const children = matterModel.delegationsBySupervisor.get(b.sessionId) ?? [];
        for (const d of children) {
          if (visibleIds.has(d.childSessionId) && d.childSessionId !== b.sessionId) {
            delegatedChildInMatter.add(d.childSessionId);
            const list = childrenBySup.get(b.sessionId) ?? [];
            const childSession = filteredById.get(d.childSessionId);
            if (childSession && !list.some((x) => x.session.id === childSession.id)) {
              list.push({ session: childSession, delegation: d });
              childrenBySup.set(b.sessionId, list);
            }
          }
        }
      }

      const topBindings = visibleBindings
        .filter((b) => !delegatedChildInMatter.has(b.sessionId))
        .sort((a, b) => {
          if (a.role !== b.role) return a.role === 'coordinator' ? -1 : 1;
          const sa = filteredById.get(a.sessionId);
          const sb = filteredById.get(b.sessionId);
          return (sb?.updatedAt ?? '').localeCompare(sa?.updatedAt ?? '');
        });

      const renderedSessions = new Set<string>();
      const renderSessionBranch = (
        sessionId: string,
        indent: number,
        delegation?: MatterDelegation,
      ): ReactNode[] => {
        if (renderedSessions.has(sessionId)) return [];
        const s = filteredById.get(sessionId);
        if (!s) return [];
        renderedSessions.add(sessionId);
        const b = bindingMap.get(sessionId);
        const out: ReactNode[] = [renderSessionItem(s, { role: b?.role, delegation, indent })];
        for (const child of childrenBySup.get(sessionId) ?? []) {
          out.push(...renderSessionBranch(child.session.id, indent + 1, child.delegation));
        }
        return out;
      };

      const sessionNodes: ReactNode[] = [];
      for (const b of topBindings) {
        sessionNodes.push(...renderSessionBranch(b.sessionId, 0));
      }
      // Render any remaining sessions (e.g. if a mutual edge existed) cleanly without loss.
      for (const b of visibleBindings) {
        if (!renderedSessions.has(b.sessionId)) {
          sessionNodes.push(...renderSessionBranch(b.sessionId, 0));
        }
      }

      const childMatters = matterModel.childrenByParent.get(matter.id) ?? [];

      return (
        <section
          key={matter.id}
          className="matter-node"
          style={depth > 0 ? { marginLeft: Math.min(depth, 5) * 12 } : undefined}
          data-testid="matter-node"
          data-matter-id={matter.id}
        >
          <div className="matter-node-head">
            <button
              type="button"
              className="matter-node-toggle"
              aria-expanded={!collapsed}
              aria-label={collapsed ? '展开事项' : '折叠事项'}
              onClick={() =>
                setCollapsedMatters((prev) => ({ ...prev, [matter.id]: !prev[matter.id] }))
              }
            >
              <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={12} />
            </button>
            <button
              type="button"
              className="matter-node-title"
              title={matter.summary || matter.title}
              onClick={() => onOpenMatter?.(matter.id)}
            >
              <Icon name="folder" size={13} />
              <span>{matter.title}</span>
              <span className="matter-node-count">{stats.sessions}</span>
              {stats.needsHuman > 0 && (
                <span className="matter-alert-pill">
                  {isEn ? `Alert ${stats.needsHuman}` : `待介入 ${stats.needsHuman}`}
                </span>
              )}
            </button>
            {onCreateInMatter && (
              <button
                type="button"
                className="matter-node-add"
                title={isEn ? 'New coordinator session in matter' : '在事项中新建主控会话'}
                aria-label={isEn ? 'New coordinator session' : '在事项中新建主控会话'}
                onClick={() => onCreateInMatter(matter.id, 'coordinator')}
              >
                <Icon name="plus" size={12} />
              </button>
            )}
          </div>
          {!collapsed && (
            <div className="matter-node-body">
              {sessionNodes.length > 0 && <ul className="session-list">{sessionNodes}</ul>}
              {childMatters.map((child) => renderMatterNode(child, depth + 1, nextVisited))}
              {sessionNodes.length === 0 && childMatters.length === 0 && (
                <p className="matter-node-empty">
                  {isEn
                    ? 'No sessions yet — click title to configure.'
                    : '暂无会话，点击事项名配置或新建'}
                </p>
              )}
            </div>
          )}
        </section>
      );
    }

    return (
      <>
        {!grouped && (
          <div className="matter-section-bar">
            <span className="matter-section-label">
              <span>{isEn ? 'Matters' : '事项'}</span>
              {matterModel.activeMatters.length > 0 && (
                <small>{matterModel.activeMatters.length}</small>
              )}
            </span>
            {onCreateMatter && (
              <button
                type="button"
                className="matter-create-btn"
                data-testid="create-matter-btn"
                onClick={() => onCreateMatter(null)}
                aria-label={isEn ? 'New Matter' : '新建事项分组'}
                title={
                  isEn ? 'New Matter (recursive group)' : '新建事项分组（支持多级嵌套与主控托管）'
                }
              >
                <Icon name="plus" size={12} />
                <span>{isEn ? 'New Matter' : '新建事项'}</span>
              </button>
            )}
          </div>
        )}
        {!grouped && matterModel.activeMatters.length > 0 && (
          <div className="matter-tree" data-testid="matter-tree">
            {(matterModel.childrenByParent.get('__root__') ?? []).map((rootMatter) =>
              renderMatterNode(rootMatter, 0),
            )}
          </div>
        )}
      </>
    );
  }
  function Header({ session, isEn }: PierWebSlotContexts['session.header.actions']) {
    const mattersWorkspace = workspace;
    const onOpenMatter = open;
    const onCreateMatter = create;
    const onAssignMatter = assign;
    const matterMenu = useRef<HTMLDetailsElement>(null);
    const activeMatters = (mattersWorkspace?.matters ?? []).filter((m) => m.status === 'active');
    const sessionBinding = session
      ? mattersWorkspace?.bindings.find((b) => b.sessionId === session.id)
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
            title={
              isEn ? `Open matter ${sessionMatter.title}` : `打开事项「${sessionMatter.title}」`
            }
            onClick={() => onOpenMatter?.(sessionMatter.id)}
          >
            <Icon name="folder" size={11} />
            <span>{sessionMatter.title}</span>
            {sessionBinding?.role === 'coordinator' && <em>{isEn ? 'Lead' : '主控'}</em>}
          </button>
        )}
        {mattersWorkspace && onAssignMatter && (
          <details className="head-menu" ref={matterMenu}>
            <summary
              className="icon-button"
              aria-label={isEn ? 'Assign to matter' : '归入事项'}
              title={isEn ? 'Assign to matter' : '归入事项 / 事项管理'}
              data-testid="thread-matter-menu"
            >
              <Icon name="folder" size={15} />
            </summary>
            <nav aria-label={isEn ? 'Matter actions' : '事项归属'}>
              {sessionMatter && onOpenMatter && (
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
              {onCreateMatter && (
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
              )}
            </nav>
          </details>
        )}
      </>
    );
  }
  function Fields({
    busy,
    pluginData,
    setPluginData,
    enableMcp,
  }: PierWebSlotContexts['new-session.fields']) {
    const context = pluginData.matters as CreateMatterContext | undefined;
    const matterId = context?.matterId ?? '';
    const matterRole = context?.role ?? 'coordinator';
    const setMatterId = (id: string) =>
      setPluginData(
        id ? { matterId: id, role: matterRole, contextMode: 'collaborate' } : undefined,
      );
    const setMatterRole = (role: MatterSessionRole) => setPluginData({ ...context, role });
    const activeMatters = workspace!.matters.filter((m) => m.status === 'active');
    const selectedMatter = activeMatters.find((m) => m.id === matterId);
    return (
      <>
        {activeMatters.length > 0 && (
          <div className="launch-matter-row" data-testid="new-session-matter-row">
            <Icon name="folder" size={13} />
            <select
              aria-label="所属事项"
              value={matterId}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.value;
                setMatterId(next);
                if (next) enableMcp();
              }}
            >
              <option value="">独立会话（零事项注入）</option>
              {activeMatters.map((m) => (
                <option key={m.id} value={m.id}>
                  事项：{m.title}
                </option>
              ))}
            </select>
            {selectedMatter && (
              <select
                aria-label="事项角色"
                value={matterRole}
                disabled={busy}
                onChange={(event) => {
                  setMatterRole(event.target.value as MatterSessionRole);
                }}
              >
                <option value="coordinator">主控会话</option>
                <option value="member">协作子会话</option>
              </select>
            )}
            {selectedMatter && (
              <small className="launch-matter-hint">仅此事项会话可按需拉取共享记忆</small>
            )}
          </div>
        )}
      </>
    );
  }
}
