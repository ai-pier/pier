import type { Session } from '@ai-pier/core';
import type { SidebarSessionMenuItem } from '@ai-pier/core/plugin';
import { formatError } from './api.ts';
import type { MattersWebStore } from './store.ts';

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
