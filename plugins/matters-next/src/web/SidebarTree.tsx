import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Session } from '@ai-pier/core';
import type {
  PierWebSlotContexts,
  SidebarSessionMenuItem,
  SidebarSessionPill,
  SidebarSessionRowHandle,
  SidebarSessionRowOptions,
} from '@ai-pier/core/plugin';
import {
  formatError,
  isOpenDelegation,
  isUrgentDelegation,
  type Binding,
  type Delegation,
  type Matter,
} from './api.ts';
import { Icon } from './Icon.tsx';
import type { MattersWebStore } from './store.ts';

function MountedSessionRow({
  mountSessionRow,
  options,
  sig,
}: {
  mountSessionRow: PierWebSlotContexts['sidebar.top']['mountSessionRow'];
  options: SidebarSessionRowOptions;
  sig: string;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const handleRef = useRef<SidebarSessionRowHandle | null>(null);
  const lastSessionRef = useRef<Session | undefined>(undefined);
  const lastSigRef = useRef<string>('');

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handle = mountSessionRow(el, options);
    handleRef.current = handle;
    lastSessionRef.current = options.session;
    lastSigRef.current = sig;
    return () => {
      handle.dispose();
      handleRef.current = null;
    };
  }, [mountSessionRow]);

  useLayoutEffect(() => {
    if (lastSessionRef.current === options.session && lastSigRef.current === sig) return;
    lastSessionRef.current = options.session;
    lastSigRef.current = sig;
    handleRef.current?.update(options);
  }, [options.session, sig]);

  return <li ref={ref} className="session-item" />;
}

export function buildRowPresentation({
  session,
  binding,
  delegation,
  supervisorTitle,
  isEn,
}: {
  session: Session;
  binding: Binding;
  delegation?: Delegation;
  supervisorTitle?: string;
  isEn: boolean;
}): { pills: SidebarSessionPill[]; subtitle?: string; subtitleTitle?: string } {
  const pills: SidebarSessionPill[] = [];
  let subtitle: string | undefined;
  let subtitleTitle: string | undefined;

  if (delegation) {
    const sup = supervisorTitle || delegation.supervisorSessionId.slice(0, 8);
    const round =
      delegation.autoRounds > 0
        ? isEn
          ? `${delegation.autoRounds}/${delegation.maxAutoRounds}`
          : `第 ${delegation.autoRounds}/${delegation.maxAutoRounds} 轮`
        : '';
    if (delegation.status === 'needs-human') {
      pills.push({
        label: round
          ? isEn
            ? `Input · ${round}`
            : `待介入 · ${round}`
          : isEn
            ? 'Needs input'
            : '待介入',
        tone: 'danger',
        title: delegation.escalation?.reason,
      });
      subtitle = delegation.escalation?.reason || (isEn ? `By "${sup}"` : `由「${sup}」托管`);
      subtitleTitle = delegation.escalation?.reason || subtitle;
    } else if (delegation.status === 'waiting-approval') {
      pills.push({
        label: isEn ? 'Approval' : '待审批',
        tone: 'warning',
        title: delegation.goal,
      });
      subtitle = isEn ? `By "${sup}"` : `由「${sup}」托管`;
    } else if (delegation.status === 'reviewing') {
      pills.push({
        label: round
          ? isEn
            ? `Review · ${round}`
            : `待验收 · ${round}`
          : isEn
            ? 'Reviewing'
            : '待验收',
        tone: 'warning',
        title: delegation.goal,
      });
      subtitle = isEn ? `By "${sup}"` : `由「${sup}」托管`;
    } else if (delegation.status === 'active') {
      const revising = delegation.autoRounds > 0;
      pills.push({
        label: revising
          ? isEn
            ? `Revising · ${round}`
            : `修订中 · ${round}`
          : isEn
            ? 'Delegated'
            : '托管中',
        tone: revising ? 'warning' : 'active',
        title: delegation.goal,
      });
      subtitle = isEn ? `By "${sup}"` : `由「${sup}」托管`;
    } else if (delegation.status === 'paused-by-human') {
      pills.push({
        label: isEn ? 'Taken over' : '已接管',
        tone: 'neutral',
        title: delegation.goal,
      });
      subtitle = isEn ? `By "${sup}"` : `由「${sup}」托管`;
    } else if (delegation.status === 'completed') {
      pills.push({
        label: isEn ? 'Accepted' : '已验收',
        tone: 'muted',
        title: delegation.goal,
      });
      subtitle = isEn ? `By "${sup}"` : `由「${sup}」托管`;
    } else {
      pills.push({
        label: isEn ? 'Cancelled' : '已取消',
        tone: 'muted',
      });
    }
  } else if (binding.role === 'coordinator') {
    pills.push({
      label: isEn ? 'Lead' : '主控',
      tone: 'neutral',
    });
  } else {
    pills.push({
      label: isEn ? 'Filed' : '仅归类',
      tone: 'muted',
    });
  }

  return { pills, subtitle, subtitleTitle };
}

export function buildSessionMenuItems({
  store,
  session,
  isEn,
}: {
  store: MattersWebStore;
  session: Session;
  isEn: boolean;
}): SidebarSessionMenuItem[] {
  const snap = store.getSnapshot();
  const binding = snap.bindings.find((b) => b.sessionId === session.id);
  const activeMatters = snap.matters.filter((m) => m.status === 'active');

  async function run(fn: () => Promise<unknown>) {
    try {
      await fn();
      await store.refreshWorkspace();
    } catch (err) {
      store.setError(formatError(err, isEn));
    }
  }

  const isRemote = Boolean(session.device);

  if (!binding) {
    const items: SidebarSessionMenuItem[] = [];
    if (activeMatters.length > 0) {
      if (!isRemote) {
        items.push({
          id: 'mn-assign-lead',
          label: isEn ? 'Join matter as lead' : '加入事项并设为「主控」',
          icon: 'star',
          children: activeMatters.map((m) => ({
            id: `mn-assign-lead-${m.id}`,
            label: m.title,
            onSelect: () =>
              void run(() =>
                store.api.assignSession(session.id, {
                  matterId: m.id,
                  role: 'coordinator',
                  contextMode: 'collaborate',
                }),
              ),
          })),
        });
      }
      items.push({
        id: 'mn-assign-file',
        label: isEn ? 'File into matter' : '加入事项（仅归类）',
        icon: 'folder',
        children: activeMatters.map((m) => ({
          id: `mn-assign-file-${m.id}`,
          label: m.title,
          onSelect: () =>
            void run(() =>
              store.api.assignSession(session.id, {
                matterId: m.id,
                role: 'member',
                contextMode: 'organize',
              }),
            ),
        })),
      });
    }
    if (!isRemote) {
      items.push({
        id: 'mn-create-from-session',
        label: isEn ? 'New matter with this as lead' : '以此对话新建事项（主控）',
        icon: 'folder',
        dividerBefore: items.length > 0,
        onSelect: () => store.openCreateMatter({ coordinatorSessionId: session.id }),
      });
    }
    return items;
  }

  const openDel = store.getOpenDelegationForChild(session.id);
  const items: SidebarSessionMenuItem[] = [
    {
      id: 'mn-open-matter',
      label: isEn ? 'Open matter details' : '查看所属事项',
      icon: 'folder',
      onSelect: () =>
        store.openMatterDetail(
          binding.matterId,
          'new-session',
          binding.role === 'coordinator' ? session.id : undefined,
          session.id,
        ),
    },
  ];

  if (!openDel) {
    if (binding.role !== 'coordinator') {
      if (!isRemote) {
        items.push({
          id: 'mn-promote-lead',
          label: isEn ? 'Promote to lead' : '设为「主控」',
          icon: 'star',
          onSelect: () =>
            void run(() =>
              store.api.assignSession(session.id, {
                matterId: binding.matterId,
                role: 'coordinator',
                contextMode: 'collaborate',
              }),
            ),
        });
      }
    } else {
      items.push({
        id: 'mn-set-filed',
        label: isEn ? 'Change to filed only' : '改为「仅归类」',
        icon: 'archive',
        onSelect: () =>
          void run(() =>
            store.api.assignSession(session.id, {
              matterId: binding.matterId,
              role: 'member',
              contextMode: 'organize',
            }),
          ),
      });
    }
  }

  // Explicit workState changes ONLY call /note (never implicitly complete or take over delegations).
  if (binding.workState === 'active') {
    items.push({
      id: 'mn-mark-done',
      label: isEn ? 'Mark done' : '标为已完成',
      icon: 'check',
      dividerBefore: true,
      onSelect: () => void run(() => store.api.noteSession(session.id, { workState: 'done' })),
    });
    items.push({
      id: 'mn-mark-archived',
      label: isEn ? 'Archive' : '归档',
      icon: 'archive',
      onSelect: () => void run(() => store.api.noteSession(session.id, { workState: 'archived' })),
    });
  } else {
    items.push({
      id: 'mn-mark-active',
      label: isEn ? 'Restore to active' : '恢复活跃',
      icon: 'restore',
      dividerBefore: true,
      onSelect: () => void run(() => store.api.noteSession(session.id, { workState: 'active' })),
    });
  }

  items.push({
    id: 'mn-unassign',
    label: isEn ? 'Remove from matter' : '移出事项（恢复独立对话）',
    icon: 'logout',
    tone: 'danger',
    dividerBefore: true,
    disabled: Boolean(openDel),
    onSelect: () => void run(() => store.api.unassignSession(session.id)),
  });

  return items;
}

export function SidebarMattersSlot({
  store,
  context,
}: {
  store: MattersWebStore;
  context: PierWebSlotContexts['sidebar.top'];
}) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { sessions, selectedSessionId, isEn, grouped, hasActiveFilter, mountSessionRow } = context;
  const [collapsedMatters, setCollapsedMatters] = useState<Record<string, boolean>>({});
  const [expandedHistory, setExpandedHistory] = useState<Record<string, boolean>>({});

  const activeMatters = useMemo(
    () => snap.matters.filter((m) => m.status === 'active'),
    [snap.matters],
  );
  const sessionsById = useMemo(
    () => new Map(store.host.getState().sessions.map((s) => [s.id, s])),
    [store, snap.revision, sessions],
  );
  const filteredIds = useMemo(() => new Set(sessions.map((s) => s.id)), [sessions]);
  const childrenByParent = useMemo(() => {
    const map = new Map<string | null, Matter[]>();
    const activeSet = new Set(activeMatters.map((m) => m.id));
    for (const m of activeMatters) {
      const parentKey = m.parentId && activeSet.has(m.parentId) ? m.parentId : null;
      const list = map.get(parentKey);
      if (list) list.push(m);
      else map.set(parentKey, [m]);
    }
    return map;
  }, [activeMatters]);

  if (grouped) return null;

  function renderMatterNode(matter: Matter, depth: number) {
    const bindings = snap.bindings.filter(
      (b) => b.matterId === matter.id && filteredIds.has(b.sessionId),
    );
    const childMatters = childrenByParent.get(matter.id) ?? [];
    if (hasActiveFilter && !bindings.length && !childMatters.length) return null;

    const collapsed = Boolean(collapsedMatters[matter.id]) && !hasActiveFilter;
    const urgentCount = snap.delegations.filter(
      (d) => d.matterId === matter.id && isUrgentDelegation(d),
    ).length;

    type Entry = { session: Session; binding: Binding; delegation?: Delegation; indent: number };
    const activeEntries: Entry[] = [];
    const historyEntries: Entry[] = [];

    const bySession = new Map<
      string,
      { session: Session; binding: Binding; delegation?: Delegation }
    >();
    for (const b of bindings) {
      const s = sessions.find((item) => item.id === b.sessionId);
      if (!s) continue;
      bySession.set(s.id, {
        session: s,
        binding: b,
        delegation: store.getDelegationForChild(s.id, matter.id),
      });
    }

    const placed = new Set<string>();
    const isHistoryItem = (item: {
      session: Session;
      binding: Binding;
      delegation?: Delegation;
    }) => {
      if (item.delegation && isOpenDelegation(item.delegation)) return false;
      if (item.binding.workState !== 'active') return true;
      if (
        item.binding.role !== 'coordinator' &&
        item.delegation &&
        (item.delegation.status === 'completed' || item.delegation.status === 'cancelled')
      ) {
        return true;
      }
      return false;
    };

    const sortedItems = [...bySession.values()].sort((a, b) =>
      b.session.updatedAt.localeCompare(a.session.updatedAt),
    );

    const hasVisibleOpenSupervisor = (item: {
      session: Session;
      binding: Binding;
      delegation?: Delegation;
    }) => {
      if (!item.delegation || !isOpenDelegation(item.delegation)) return false;
      const supId = item.delegation.supervisorSessionId;
      if (!supId || supId === item.session.id) return false;
      const sup = bySession.get(supId);
      return Boolean(sup && !isHistoryItem(sup));
    };

    const placeChildren = (supervisorId: string, indent: number) => {
      for (const child of sortedItems) {
        if (placed.has(child.session.id)) continue;
        if (
          child.delegation &&
          isOpenDelegation(child.delegation) &&
          child.delegation.supervisorSessionId === supervisorId
        ) {
          activeEntries.push({ ...child, indent });
          placed.add(child.session.id);
          placeChildren(child.session.id, Math.min(indent + 1, 2));
        }
      }
    };

    // First place root active coordinators (without a visible open lead) and their delegated subtrees.
    for (const item of sortedItems) {
      if (placed.has(item.session.id)) continue;
      if (item.binding.role !== 'coordinator' || isHistoryItem(item)) continue;
      if (hasVisibleOpenSupervisor(item)) continue;
      activeEntries.push({ ...item, indent: 0 });
      placed.add(item.session.id);
      placeChildren(item.session.id, 1);
    }

    // Place remaining items (cycle-breaking coordinators, open delegations without visible lead, organize-only, or history).
    for (const item of sortedItems) {
      if (placed.has(item.session.id)) continue;
      if (isHistoryItem(item)) {
        historyEntries.push({ ...item, indent: 0 });
        placed.add(item.session.id);
      } else {
        activeEntries.push({ ...item, indent: 0 });
        placed.add(item.session.id);
        placeChildren(item.session.id, 1);
      }
    }

    const historyOpen =
      Boolean(expandedHistory[matter.id]) ||
      hasActiveFilter ||
      historyEntries.some((entry) => entry.session.id === selectedSessionId);

    const renderEntry = (entry: Entry, muted: boolean) => {
      const supTitle = entry.delegation
        ? sessionsById.get(entry.delegation.supervisorSessionId)?.title ||
          snap.bindings.find((b) => b.sessionId === entry.delegation?.supervisorSessionId)
            ?.summary ||
          undefined
        : undefined;
      const pres = buildRowPresentation({
        session: entry.session,
        binding: entry.binding,
        delegation: entry.delegation,
        supervisorTitle: supTitle,
        isEn,
      });
      const rowSig = `${snap.revision}#${isEn ? 1 : 0}#${entry.indent}#${muted ? 1 : 0}#${pres.subtitle ?? ''}#${pres.subtitleTitle ?? ''}#${pres.pills.map((p) => `${p.label}:${p.tone ?? ''}:${p.title ?? ''}`).join('|')}`;
      return (
        <MountedSessionRow
          key={entry.session.id}
          mountSessionRow={mountSessionRow}
          sig={rowSig}
          options={{
            session: entry.session,
            pills: pres.pills,
            subtitle: pres.subtitle,
            subtitleTitle: pres.subtitleTitle,
            indent: entry.indent,
            muted,
            menuItems: buildSessionMenuItems({ store, session: entry.session, isEn }),
          }}
        />
      );
    };

    return (
      <section
        key={matter.id}
        className="mn-matter-node"
        data-testid={`mn-matter-${matter.id}`}
        style={depth > 0 ? { paddingLeft: Math.min(depth, 3) * 10 } : undefined}
      >
        <div className="mn-matter-row">
          <button
            type="button"
            className="mn-matter-toggle"
            aria-expanded={!collapsed}
            onClick={() => setCollapsedMatters((prev) => ({ ...prev, [matter.id]: !collapsed }))}
          >
            <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={12} />
            <Icon name="folder" size={13} />
            <span className="mn-matter-title">{matter.title}</span>
            {urgentCount > 0 && (
              <span
                className="mn-urgent-badge"
                data-testid={`mn-matter-urgent-${matter.id}`}
                title={isEn ? `${urgentCount} waiting for you` : `${urgentCount} 项待确认`}
              >
                {urgentCount}
              </span>
            )}
          </button>

          <div className="mn-matter-actions">
            <button
              type="button"
              className="mn-tiny-btn"
              data-testid={`mn-matter-new-${matter.id}`}
              aria-label={isEn ? `New chat in ${matter.title}` : `在「${matter.title}」新建对话`}
              title={isEn ? 'New chat in matter' : '在事项内新建对话'}
              onClick={() => store.openMatterDetail(matter.id, 'new-session')}
            >
              <Icon name="plus" size={12} />
            </button>
            <button
              type="button"
              className="mn-tiny-btn"
              data-testid={`mn-matter-detail-${matter.id}`}
              aria-label={isEn ? `Open ${matter.title} details` : `打开「${matter.title}」详情`}
              title={isEn ? 'Matter details' : '事项详情与共享记忆'}
              onClick={() => store.openMatterDetail(matter.id, 'memory')}
            >
              <Icon name="sliders" size={12} />
            </button>
          </div>
        </div>

        {!collapsed && (
          <div className="mn-matter-children">
            {activeEntries.length > 0 && (
              <ul className="session-list mn-session-list">
                {activeEntries.map((entry) => renderEntry(entry, false))}
              </ul>
            )}

            {historyEntries.length > 0 && (
              <div className="mn-history-block">
                <button
                  type="button"
                  className="mn-history-toggle"
                  data-testid={`mn-history-toggle-${matter.id}`}
                  aria-expanded={historyOpen}
                  onClick={() =>
                    setExpandedHistory((prev) => ({ ...prev, [matter.id]: !historyOpen }))
                  }
                >
                  <Icon name={historyOpen ? 'chevronDown' : 'chevronRight'} size={11} />
                  <span>
                    {isEn
                      ? `Completed / archived (${historyEntries.length})`
                      : `已完成 / 历史（${historyEntries.length}）`}
                  </span>
                </button>
                {historyOpen && (
                  <ul className="session-list mn-session-list">
                    {historyEntries.map((entry) => renderEntry(entry, true))}
                  </ul>
                )}
              </div>
            )}

            {childMatters.map((child) => renderMatterNode(child, depth + 1))}
          </div>
        )}
      </section>
    );
  }

  const rootMatters = childrenByParent.get(null) ?? [];

  return (
    <div className="mn-sidebar-zone" data-testid="mn-matter-tree">
      <div className="mn-sidebar-head">
        <span>{isEn ? 'Matters' : '事项'}</span>
        <button
          type="button"
          className="mn-tiny-btn"
          data-testid="mn-create-matter-btn"
          aria-label={isEn ? 'New matter' : '新建事项'}
          title={isEn ? 'New matter' : '新建事项'}
          onClick={() => store.openCreateMatter()}
        >
          <Icon name="plus" size={13} />
        </button>
      </div>

      {rootMatters.length > 0 ? (
        <div className="mn-matter-list">{rootMatters.map((m) => renderMatterNode(m, 0))}</div>
      ) : (
        <p className="mn-sidebar-empty">
          {isEn
            ? 'No matters yet. Click + to create one.'
            : '暂无事项，点右上角 ＋ 新建或直接开聊。'}
        </p>
      )}
    </div>
  );
}
