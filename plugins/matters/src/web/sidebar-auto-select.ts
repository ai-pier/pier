import type { Session } from '@ai-pier/core';
import { compareMatterTimestamps, type MatterSessionBinding } from '../model.ts';
import { STANDALONE_SCOPE, collectActiveSubtreeIds, type MatterModel } from './sidebar-model.ts';

export function resolveAutoSessionForTarget(
  m: MatterModel,
  targetScope: string,
  sessions: readonly Session[],
  lastSessionByScope: Readonly<Record<string, string>>,
): string | undefined {
  const sessionById = new Map(sessions.map((s) => [s.id, s]));
  if (targetScope === STANDALONE_SCOPE) {
    const rememberedId = lastSessionByScope[STANDALONE_SCOPE];
    if (rememberedId && sessionById.has(rememberedId) && !m.bindingBySession.has(rememberedId)) {
      return rememberedId;
    }
    const standalones = sessions
      .filter((s) => !m.bindingBySession.has(s.id))
      .sort(
        (a, b) =>
          compareMatterTimestamps(b.updatedAt ?? '', a.updatedAt ?? '') || a.id.localeCompare(b.id),
      );
    return standalones[0]?.id;
  }
  if (!m.matterById.has(targetScope)) return undefined;
  const subtree = collectActiveSubtreeIds(m, targetScope);
  // 1. Restore last opened session if still in this matter's active subtree and not archived.
  const rememberedId = lastSessionByScope[targetScope];
  if (rememberedId) {
    const rememberedBinding = m.bindingBySession.get(rememberedId);
    if (
      rememberedBinding &&
      subtree.has(rememberedBinding.matterId) &&
      rememberedBinding.workState !== 'archived' &&
      sessionById.has(rememberedId)
    ) {
      return rememberedId;
    }
  }
  const candidates: Array<{ binding: MatterSessionBinding; session: Session }> = [];
  for (const mid of subtree) {
    for (const b of m.bindingsByMatter.get(mid) ?? []) {
      if (b.workState === 'archived') continue;
      const s = sessionById.get(b.sessionId);
      if (s) candidates.push({ binding: b, session: s });
    }
  }
  if (candidates.length === 0) return undefined;
  // 2. Fallback to the most recently active unarchived coordinator (prefer workState === 'active' over 'done').
  const coordinators = candidates
    .filter((c) => c.binding.role === 'coordinator')
    .sort((a, b) => {
      const aActive = a.binding.workState === 'active' ? 1 : 0;
      const bActive = b.binding.workState === 'active' ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return (
        compareMatterTimestamps(
          b.binding.lastReplyAt || b.session.updatedAt || '',
          a.binding.lastReplyAt || a.session.updatedAt || '',
        ) || a.session.id.localeCompare(b.session.id)
      );
    });
  if (coordinators.length > 0) return coordinators[0].session.id;
  // 3. Fallback to the most recently active unarchived member session.
  const members = [...candidates].sort((a, b) => {
    const aActive = a.binding.workState === 'active' ? 1 : 0;
    const bActive = b.binding.workState === 'active' ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return (
      compareMatterTimestamps(b.session.updatedAt ?? '', a.session.updatedAt ?? '') ||
      a.session.id.localeCompare(b.session.id)
    );
  });
  return members[0]?.session.id;
}
