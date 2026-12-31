import { stripCaptainEnvelope, type Session } from '@ai-pier/core';
import type {
  BubblePresentation,
  MentionRank,
  MessageActionContext,
  MessageActionItem,
  MessageActionProvider,
  PierCoordinatorAssistRequest,
  PierCoordinatorResolver,
  PierCoordinatorResolverContext,
  PierWebPluginHost,
  PierWebState,
  SidebarSessionMenuItem,
  SidebarSessionPill,
} from '@ai-pier/core/plugin';

type HostMethodKey = {
  [K in keyof PierWebPluginHost]-?: NonNullable<PierWebPluginHost[K]> extends (
    ...args: never[]
  ) => unknown
    ? K
    : never;
}[keyof PierWebPluginHost];

type HostCallback<K extends HostMethodKey> = Parameters<NonNullable<PierWebPluginHost[K]>>[0];

export function transformBubblePresentation(
  transformers: ReadonlySet<HostCallback<'registerBubbleTransformer'>>,
  raw: string,
): BubblePresentation {
  let text = raw;
  const pills: NonNullable<BubblePresentation['pills']> = [];
  for (const fn of transformers) {
    const result = fn(text);
    text = result.text;
    if (result.pills) pills.push(...result.pills);
  }
  const captain = stripCaptainEnvelope(text);
  if (captain.stripped) {
    text = captain.text;
    if (!pills.some((pill) => pill.label === 'Captain')) {
      pills.push({ label: 'Captain', tone: 'muted' });
    }
  }
  return { text, pills };
}

export function mergeMentionRanks(
  rankers: ReadonlySet<HostCallback<'registerMentionRanker'>>,
  context: Parameters<HostCallback<'registerMentionRanker'>>[0],
): Map<string, MentionRank> {
  const ranks = new Map<string, MentionRank>();
  for (const fn of rankers) {
    for (const [id, item] of fn(context)) {
      const previous = ranks.get(id);
      ranks.set(id, { ...previous, ...item, score: item.score + (previous?.score ?? 0) });
    }
  }
  return ranks;
}

export function mergeSidebarPartitions(
  partitioners: ReadonlySet<HostCallback<'registerSidebarPartitioner'>>,
  sessions: PierWebState['sessions'],
  context?: { hasActiveFilter: boolean; isEn?: boolean },
) {
  const hidden = new Set<string>();
  const attention = new Set<string>();
  const suppressedFailureAttention = new Set<string>();
  const labels = new Map<string, string>();
  const pills = new Map<string, readonly SidebarSessionPill[]>();
  let groups = false;
  let suppressStandalone = false;
  let standaloneFocused = false;
  let suppressEmptyState = false;
  for (const fn of partitioners) {
    const result = fn(sessions, context);
    for (const id of result.hiddenSessionIds) hidden.add(id);
    for (const id of result.attentionSessionIds ?? []) attention.add(id);
    for (const id of result.suppressedFailureAttentionIds ?? []) {
      suppressedFailureAttention.add(id);
    }
    for (const [id, label] of result.searchLabels ?? []) labels.set(id, label);
    for (const [id, items] of result.sessionPills ?? []) {
      const previous = pills.get(id);
      pills.set(id, previous ? [...previous, ...items] : items);
    }
    groups ||= !!result.hasGroups;
    suppressStandalone ||= !!result.suppressStandalone;
    standaloneFocused ||= !!result.standaloneFocused;
    suppressEmptyState ||= !!result.suppressEmptyState;
  }
  return {
    hidden,
    attention,
    suppressedFailureAttention,
    labels,
    ...(pills.size && { pills }),
    groups: groups || !!hidden.size,
    suppressStandalone,
    standaloneFocused,
    suppressEmptyState,
  };
}

export function collectSessionMenuItems(
  providers: ReadonlySet<HostCallback<'registerSidebarSessionMenuProvider'>>,
  session: Session,
  context: { isEn: boolean },
): SidebarSessionMenuItem[] {
  const items: SidebarSessionMenuItem[] = [];
  for (const fn of providers) {
    const contributed = fn(session, context);
    if (contributed?.length) items.push(...contributed);
  }
  return items;
}

export function collectMessageActions(
  providers: ReadonlySet<MessageActionProvider>,
  context: MessageActionContext,
): MessageActionItem[] {
  const items: MessageActionItem[] = [];
  for (const fn of providers) {
    let contributed: readonly MessageActionItem[] | undefined;
    try {
      contributed = fn(context);
    } catch (err) {
      console.warn('Message action provider threw', err);
      continue;
    }
    if (contributed?.length) items.push(...contributed);
  }
  return items;
}

export function collectCoordinatorCandidates(
  resolvers: ReadonlySet<PierCoordinatorResolver>,
  request: PierCoordinatorAssistRequest,
): string[] {
  // Explicit targetSessionId bypasses global plugin resolvers.
  if (request.targetSessionId?.trim()) return [];
  const resolverContext: PierCoordinatorResolverContext = Object.freeze({
    ...(request.capability ? { capability: request.capability } : {}),
    ...(request.pluginId ? { pluginId: request.pluginId } : {}),
    ...(request.targetScope ? { targetScope: request.targetScope } : {}),
  });
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const fn of resolvers) {
    let resolved: string | undefined;
    try {
      resolved = fn(resolverContext);
    } catch (err) {
      console.warn('Coordinator resolver threw', err);
      continue;
    }
    const trimmed = typeof resolved === 'string' ? resolved.trim() : '';
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  }
  return candidates;
}
