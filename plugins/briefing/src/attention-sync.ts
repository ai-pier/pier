import type { AttentionItem, Session } from '@ai-pier/core';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  briefingLimits,
  GLOBAL_COORDINATOR_ID,
  type BriefingItem,
  type BriefingPriority,
} from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function pickString(
  obj: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

export function pickStringArray(obj: Record<string, unknown> | undefined, key: string): string[] {
  const raw = obj?.[key];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim())
    .slice(0, briefingLimits.maxOptions);
}

function defaultSummaryForReason(reason: string): string {
  switch (reason) {
    case 'waiting-approval':
      return '等待你审批高权限操作，请查看并确认。';
    case 'waiting-input':
      return '会话正在等待你的补充输入或拍板确认。';
    case 'failed':
      return '最近一轮执行失败，请查看原因或发送新指令恢复。';
    case 'needs-human':
      return '协作流程已升级等待你拍板。';
    case 'no_progress':
      return '子任务长时间无进展，请确认是否继续或介入。';
    default:
      return `状态：${reason}`;
  }
}

function defaultActionForReason(reason: string): string {
  switch (reason) {
    case 'waiting-approval':
      return '查看并批准或拒绝该操作';
    case 'waiting-input':
      return '查看提问并直接回复确认';
    case 'failed':
      return '查看报错原因或发送新指令恢复';
    case 'needs-human':
      return '选择推荐方案或直接回复批示';
    case 'no_progress':
      return '检查进度或下发下一步指令';
    default:
      return '查看会话状态并决定下一步';
  }
}

function formatAttentionTitle(att: AttentionItem, sessionTitle: string): string {
  const raw = att.title?.trim();
  if (att.source !== 'core') {
    return (raw || sessionTitle).slice(0, briefingLimits.titleMaxChars);
  }
  const base = raw || sessionTitle;
  const suffix =
    att.reason === 'waiting-approval'
      ? ' · 等待审批'
      : att.reason === 'waiting-input'
        ? ' · 等待你回复'
        : att.reason === 'failed'
          ? ' · 执行失败'
          : '';
  return `${base}${suffix}`.slice(0, briefingLimits.titleMaxChars);
}

export interface ClassifiedAttentionItem {
  att: AttentionItem;
  dedupeKey: string;
  priority: BriefingPriority;
  sessionId: string;
  sessionTitle: string;
  groupId?: string;
  groupTitle?: string;
  ancestorGroupIds?: readonly string[];
  title: string;
  summary: string;
  suggestedOptions: string[];
  recommendedAction: string;
  trackKey: string;
  attentionAt?: string;
  atMs?: number;
}

/**
 * Single source of truth converting host `/api/attention` entries into actionable
 * Overview items. Shared identically by both the sidebar overdue-backlog hint and
 * deterministic queue reconciliation so opening Overview never shows an empty list
 * after a backlog nudge.
 */
export function classifyActionableAttentionItems(input: {
  attentionItems: readonly AttentionItem[];
  coordSessionIds: ReadonlySet<string>;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  sessionsById?: ReadonlyMap<string, Session>;
}): ClassifiedAttentionItem[] {
  const results: ClassifiedAttentionItem[] = [];
  const seenKeys = new Set<string>();

  for (const att of input.attentionItems) {
    if (att.source === 'briefing') continue;
    const sessionId = att.sessionId;
    if (!sessionId || input.coordSessionIds.has(sessionId)) continue;

    const topo = input.topology.get(sessionId);
    // Core session triage for managed child sessions belongs to their coordinator;
    // explicit plugin human escalations (e.g. Matters `needs-human`) stay visible.
    if (att.source === 'core' && topo?.isManagedChild) continue;

    let priority: BriefingPriority;
    if (
      att.reason === 'waiting-approval' ||
      att.reason === 'waiting-input' ||
      att.reason === 'needs-human'
    ) {
      priority = 'urgent';
    } else if (att.reason === 'failed' || att.reason === 'no_progress') {
      priority = 'failed';
    } else if (att.severity === 'urgent') {
      priority = 'urgent';
    } else if (att.severity === 'warning') {
      priority = 'review';
    } else {
      continue;
    }

    const dedupeKey =
      att.source === 'core'
        ? `det:${att.reason === 'waiting-approval' ? 'approval' : att.reason}:${sessionId}`
        : `det:plugin:${att.reason}:${att.resourceId || att.id}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const meta = asRecord(att.metadata);
    const groupId =
      topo?.groupId ?? att.parentResourceId ?? pickString(meta, 'matterId', 'groupId');
    const groupTitle = topo?.groupTitle ?? pickString(meta, 'matterTitle', 'groupTitle');
    const ancestorGroupIds = topo?.ancestorGroupIds?.length ? topo.ancestorGroupIds : undefined;
    const session = input.sessionsById?.get(sessionId);
    const sessionTitle =
      session?.title?.trim() ||
      (att.source === 'core' ? att.title?.trim() : undefined) ||
      sessionId;
    const title = formatAttentionTitle(att, sessionTitle);
    const summary = (att.summary?.trim() || defaultSummaryForReason(att.reason)).slice(
      0,
      briefingLimits.summaryMaxChars,
    );
    const suggestedOptions = pickStringArray(meta, 'options');
    const recommendedAction = defaultActionForReason(att.reason);
    const trackKey = groupId ?? sessionId;
    const attentionAt = typeof att.at === 'string' && att.at.trim() ? att.at.trim() : undefined;
    const parsedMs = attentionAt ? Date.parse(attentionAt) : Number.NaN;

    results.push({
      att,
      dedupeKey,
      priority,
      sessionId,
      sessionTitle,
      ...(groupId && { groupId }),
      ...(groupTitle && { groupTitle }),
      ...(ancestorGroupIds && { ancestorGroupIds }),
      title,
      summary,
      suggestedOptions,
      recommendedAction,
      trackKey,
      ...(attentionAt && { attentionAt }),
      ...(Number.isFinite(parsedMs) && { atMs: parsedMs }),
    });
  }

  return results;
}

export function readStoredAttentionAt(item: BriefingItem): string | undefined {
  const raw = item.metadata?.attentionAt;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function isTimestampStrictlyNewer(
  incoming: string | undefined,
  previous: string | undefined,
): boolean {
  if (!incoming || !previous) return false;
  const inMs = Date.parse(incoming);
  const prevMs = Date.parse(previous);
  if (Number.isFinite(inMs) && Number.isFinite(prevMs)) {
    return inMs > prevMs;
  }
  return incoming > previous;
}

/**
 * Returns true when an existing resolved/dismissed deterministic item already covers
 * this exact attention watermark (so manual resolve/dismiss in Overview is respected
 * and does not resurrect until a strictly newer incident arrives).
 */
export function isAttentionSuppressedByExisting(
  existing: BriefingItem | undefined,
  attentionAt: string | undefined,
): boolean {
  if (!existing) return false;
  if (existing.status !== 'resolved' && existing.status !== 'dismissed') return false;
  const prevWatermark =
    readStoredAttentionAt(existing) ?? existing.resolvedAt ?? existing.updatedAt;
  return !isTimestampStrictlyNewer(attentionAt, prevWatermark);
}

function sameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function readStoredAncestors(item: BriefingItem): readonly string[] | undefined {
  const raw = item.metadata?.ancestorGroupIds;
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((v): v is string => typeof v === 'string');
}

function itemNeedsSyncUpdate(prev: BriefingItem, entry: ClassifiedAttentionItem): boolean {
  if (prev.sessionId !== entry.sessionId) return true;
  if (prev.sessionTitle !== entry.sessionTitle) return true;
  if ((prev.groupId ?? undefined) !== (entry.groupId ?? undefined)) return true;
  if ((prev.groupTitle ?? undefined) !== (entry.groupTitle ?? undefined)) return true;
  if (prev.priority !== entry.priority) return true;
  if (prev.reason !== entry.att.reason) return true;
  if (prev.title !== entry.title) return true;
  if (prev.summary !== entry.summary) return true;
  if (!sameStringArray(prev.suggestedOptions, entry.suggestedOptions)) return true;
  if ((prev.metadata?.attentionId ?? undefined) !== entry.att.id) return true;
  if ((readStoredAttentionAt(prev) ?? undefined) !== (entry.attentionAt ?? undefined)) return true;
  if (!sameStringArray(readStoredAncestors(prev), entry.ancestorGroupIds)) return true;
  return false;
}

export interface ReconcileAttentionResult {
  upserted: number;
  resolved: number;
  changed: number;
  classified: ClassifiedAttentionItem[];
}

/**
 * Idempotent, diff-only reconciliation from live `/api/attention` items into
 * the owner's deterministic `briefing_items` queue:
 * - Inserts missing live attention items immediately (closing the "activate Overview -> empty" gap)
 * - Performs 0 SQL writes when steady-state items are unchanged
 * - Respects manual resolve/dismiss for the same `attentionAt` watermark, reopening only on strictly newer incidents
 * - Auto-resolves previously attention-synced items that disappeared from live `/api/attention`
 */
export async function reconcileAttentionItems(input: {
  store: BriefingStoreLike;
  ownerId: string;
  attentionItems: readonly AttentionItem[];
  coordSessionIds: ReadonlySet<string>;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  sessionsById?: ReadonlyMap<string, Session>;
  nowIso: string;
}): Promise<ReconcileAttentionResult> {
  const classified = classifyActionableAttentionItems({
    attentionItems: input.attentionItems,
    coordSessionIds: input.coordSessionIds,
    topology: input.topology,
    sessionsById: input.sessionsById,
  });

  const existingRows = input.store.listActiveDeterministicItems
    ? await input.store.listActiveDeterministicItems(input.ownerId)
    : await input.store.listItems({
        ownerId: input.ownerId,
        coordinatorId: GLOBAL_COORDINATOR_ID,
        statuses: ['open', 'snoozed'],
        source: 'deterministic',
        limit: briefingLimits.maxListLimit,
      });
  const existingByKey = new Map<string, BriefingItem>();
  for (const row of existingRows) {
    existingByKey.set(row.dedupeKey, row);
  }

  const activeKeys = new Set<string>();
  let upserted = 0;

  for (const entry of classified) {
    activeKeys.add(entry.dedupeKey);
    let prev = existingByKey.get(entry.dedupeKey);
    if (!prev && input.store.getItemByDedupeKey) {
      prev = await input.store.getItemByDedupeKey(
        input.ownerId,
        GLOBAL_COORDINATOR_ID,
        entry.dedupeKey,
      );
    }

    if (prev && (prev.status === 'resolved' || prev.status === 'dismissed')) {
      if (isAttentionSuppressedByExisting(prev, entry.attentionAt)) {
        continue;
      }
    } else if (prev && !itemNeedsSyncUpdate(prev, entry)) {
      continue;
    }

    const metadata: Record<string, unknown> = {
      attentionId: entry.att.id,
      attentionSource: entry.att.source,
      ...(entry.attentionAt && { attentionAt: entry.attentionAt }),
      ...(entry.ancestorGroupIds && { ancestorGroupIds: [...entry.ancestorGroupIds] }),
    };

    await input.store.upsertItem({
      ownerId: input.ownerId,
      coordinatorId: GLOBAL_COORDINATOR_ID,
      dedupeKey: entry.dedupeKey,
      sessionId: entry.sessionId,
      sessionTitle: entry.sessionTitle,
      ...(entry.groupId && { groupId: entry.groupId }),
      ...(entry.groupTitle && { groupTitle: entry.groupTitle }),
      source: 'deterministic',
      priority: entry.priority,
      reason: entry.att.reason,
      title: entry.title,
      summary: entry.summary,
      suggestedOptions: entry.suggestedOptions,
      recommendedAction: entry.recommendedAction,
      metadata,
      reopenIfClosed: true,
    });
    upserted += 1;
  }

  let resolved = 0;
  for (const prev of existingRows) {
    if (prev.status !== 'open' && prev.status !== 'snoozed') continue;
    if (typeof prev.metadata?.attentionId !== 'string') continue;
    if (activeKeys.has(prev.dedupeKey)) continue;
    await input.store.updateItemStatus(input.ownerId, prev.id, {
      status: 'resolved',
      snoozedUntil: null,
      resolvedAt: input.nowIso,
      resolvedBy: 'attention_cleared',
    });
    resolved += 1;
  }

  return { upserted, resolved, changed: upserted + resolved, classified };
}

export function buildBriefingAttentionItems(
  items: readonly BriefingItem[],
  filterSet?: ReadonlySet<string>,
): AttentionItem[] {
  const result: AttentionItem[] = [];
  for (const item of items) {
    if (item.priority === 'digest' || item.source === 'deterministic') continue;
    if (filterSet && !filterSet.has(item.sessionId)) continue;
    result.push({
      id: `plugin:briefing:item:${item.id}`,
      source: 'briefing',
      reason: item.reason,
      severity: item.priority === 'urgent' || item.priority === 'failed' ? 'urgent' : 'info',
      title: item.title,
      summary: item.summary,
      sessionId: item.sessionId,
      resourceId: item.id,
      ...(item.groupId && { parentResourceId: item.groupId }),
      at: item.updatedAt,
      dismissible: true,
      metadata: {
        priority: item.priority,
        source: item.source,
        coordinatorId: item.coordinatorId,
        suggestedOptions: item.suggestedOptions,
      },
    });
  }
  return result;
}
