import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { MattersStore } from './store.ts';

export function readMatterMemory(store: MattersStore, id: string) {
  return {
    matterId: id,
    own: store.memory(id),
    ancestors: store
      .ancestors(id)
      .map((m) => ({ matterId: m.id, matterTitle: m.title, entries: store.memory(m.id) })),
  };
}

export async function readMatterContext(
  store: MattersStore,
  host: PierPluginServerHost,
  id: string,
  query: Record<string, string>,
  focus?: string,
) {
  const matter = store.requireMatter(id);
  const all = store.listMatters();
  const ids = new Set([id]);
  if (query.includeDescendants === 'true')
    for (const parent of ids) for (const m of all) if (m.parentId === parent) ids.add(m.id);
  const live = new Map((await host.listSessions()).sessions.map((s) => [s.id, s]));
  const members = store
    .bindings()
    .filter((b) => ids.has(b.matterId))
    .map((b) => {
      const s = live.get(b.sessionId);
      const indexStatus = !b.summary
        ? 'unindexed'
        : s && s.updatedAt > (b.indexedSessionUpdatedAt ?? '')
          ? 'stale'
          : 'fresh';
      return {
        ...b,
        title: s?.title ?? b.sessionId,
        cwd: s?.cwd,
        activity: s?.activity,
        agent: s?.agent,
        deviceId: s?.device?.id,
        indexStatus,
      };
    });
  const q = query.query?.toLowerCase();
  const selected = members.filter(
    (m) =>
      (query.onlyActive !== 'true' || m.workState === 'active') &&
      (!q ||
        [m.title, m.sessionId, m.summary, m.cwd, ...(m.tags ?? [])].some((v) =>
          v?.toLowerCase().includes(q),
        )),
  );
  return {
    matter,
    ancestors: store.ancestors(id),
    children: all.filter((m) => m.parentId === id),
    memory: readMatterMemory(store, id),
    members: selected,
    rosterSummary: {
      total: members.length,
      returned: selected.length,
      active: members.filter((m) => m.workState === 'active').length,
    },
    session: focus ? store.requireBinding(focus) : undefined,
    delegations: store.listDelegations().filter((d) => ids.has(d.matterId)),
  };
}
