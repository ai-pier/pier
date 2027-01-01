import {
  delegationEscalationAlertedRevision,
  delegationEscalationAlertState,
} from './callback-state.ts';
import type { Matter, MatterDelegation } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

export const MAX_PARENT_ESCALATION_BATCH = 16;

export type ParentEscalationRaisedByKind = 'system' | 'agent';

const NON_PARENT_ALERT_RAISED_BY = new Set<string>(['human', 'user', 'cli']);

/**
 * Single source of truth for classifying whether a `needs-human` delegation escalation
 * should be single-hop routed to an active parent matter coordinator:
 * - `'system'`: system-originated escalations (`delivery_unknown` timeout, permanent wake
 *   failure, round budget circuit breaker, stall escalation).
 * - `'agent'`: agent/coordinator-initiated `matter_escalate` escalations (explicit `'agent'`,
 *   default `'coordinator'`, or a child/supervisor session ID).
 * - `undefined`: explicit human/CLI escalations (`'human'`, `'user'`, `'cli'`) or missing payload.
 */
export function classifyParentEscalationRaisedBy(
  delegation: Pick<MatterDelegation, 'status' | 'escalation' | 'escalationRevision'>,
): ParentEscalationRaisedByKind | undefined {
  if (delegation.status !== 'needs-human' || delegation.escalationRevision <= 0) {
    return undefined;
  }
  const raw = delegation.escalation?.raisedBy?.trim();
  if (!raw) return undefined;
  const normalized = raw.toLowerCase();
  if (normalized === 'system') return 'system';
  if (NON_PARENT_ALERT_RAISED_BY.has(normalized)) return undefined;
  return 'agent';
}

export interface VerifiedParentAlert {
  delegation: MatterDelegation;
  raisedByKind: ParentEscalationRaisedByKind;
  childMatter: Matter;
  parentMatter: Matter;
  parentCoordinatorSessionId: string;
}

export interface ResolveSingleHopParentTargetOptions {
  /**
   * When `true`, evaluate structural single-hop parent eligibility even if the current
   * `escalationRevision` has already been claimed or delivered (used both for authoritative
   * `parentAlertHandled` fact projection and for recovering `claimed` alerts).
   * Permanent alert delivery failures (`escalationAlertState === 'failed'`) on the current
   * revision still resolve to `undefined` so upstream consumers are not falsely suppressed.
   */
  includeAlerted?: boolean;
}

export type ParentAlertHandlingFact =
  | {
      parentAlertHandled: true;
      parentAlertMatterId: string;
      parentAlertSessionId: string;
    }
  | {
      parentAlertHandled: false;
    };

/**
 * Resolve the single-hop active parent coordinator for a system/agent-escalated `needs-human`
 * delegation. Strictly enforces:
 * 1. `status === 'needs-human'`, `raisedBy` classified as `'system' | 'agent'`, unalerted revision
 *    (unless `options.includeAlerted === true`, while still excluding permanently failed alerts
 *    for the current revision);
 * 2. Direct active parent matter (`parentId !== null && parent.status === 'active'`) with
 *    identical tenant `ownerId`;
 * 3. Active non-handed-over parent coordinator distinct from `delegation.supervisorSessionId`
 *    and distinct from `delegation.escalation.raisedBy`.
 * Never walks past 1 hop (never bubbles to grandparent).
 */
export async function resolveSingleHopParentTarget(
  store: MattersStoreLike,
  delegation: MatterDelegation,
  options?: ResolveSingleHopParentTargetOptions,
): Promise<VerifiedParentAlert | undefined> {
  const raisedByKind = classifyParentEscalationRaisedBy(delegation);
  if (!raisedByKind) return undefined;
  const alerted = delegationEscalationAlertedRevision(delegation);
  if (alerted !== undefined && alerted >= delegation.escalationRevision) {
    if (!options?.includeAlerted) return undefined;
    if (
      alerted === delegation.escalationRevision &&
      delegationEscalationAlertState(delegation) === 'failed'
    ) {
      return undefined;
    }
  }
  const childMatter = await store.getMatter(delegation.matterId);
  if (!childMatter || !childMatter.parentId) return undefined;
  const parentMatter = await store.getMatter(childMatter.parentId);
  if (!parentMatter || parentMatter.status !== 'active') return undefined;
  if ((parentMatter.ownerId ?? null) !== (childMatter.ownerId ?? null)) return undefined;
  const rawRaisedBy = delegation.escalation?.raisedBy?.trim();
  const parentBindings = await store.listBindings(parentMatter.id);
  const parentCoord = parentBindings.find(
    (b) =>
      b.role === 'coordinator' &&
      b.workState === 'active' &&
      !b.handedOverTo &&
      b.sessionId !== delegation.supervisorSessionId &&
      b.sessionId !== rawRaisedBy,
  );
  if (!parentCoord) return undefined;
  return {
    delegation,
    raisedByKind,
    childMatter,
    parentMatter,
    parentCoordinatorSessionId: parentCoord.sessionId,
  };
}

/**
 * Authoritative single-hop parent escalation handling fact derived strictly from
 * `resolveSingleHopParentTarget()`. Exposed on `plugin.matters.delegation.escalated`
 * events and `/api/attention` item metadata so upstream orchestrators never suppress
 * escalations that Matters cannot single-hop route to a direct active parent coordinator.
 */
export async function resolveParentAlertHandling(
  store: MattersStoreLike,
  delegation: MatterDelegation,
): Promise<ParentAlertHandlingFact> {
  const target = await resolveSingleHopParentTarget(store, delegation, { includeAlerted: true });
  if (!target) return { parentAlertHandled: false };
  return {
    parentAlertHandled: true,
    parentAlertMatterId: target.parentMatter.id,
    parentAlertSessionId: target.parentCoordinatorSessionId,
  };
}

export interface ParentEscalationAlertItem {
  delegationId: string;
  matterId: string;
  matterTitle: string;
  supervisorSessionId: string;
  childSessionId: string;
  escalationRevision: number;
  raisedBy: ParentEscalationRaisedByKind;
  goal: string;
  reason: string;
}

function cleanInline(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, Math.max(1, maxChars - 1)).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function cleanAttr(value: string): string {
  return value.replace(/["<>|\r\n\t]/g, '').trim();
}

/**
 * Format up to 16 child-matter `needs-human` escalations (`raisedBy=system|agent`) into a
 * single-hop, non-replying `<pier-matter-escalation-alert>` notification for the parent
 * matter's active coordinator.
 */
export function formatParentEscalationAlertEnvelope(
  items: readonly ParentEscalationAlertItem[],
): string {
  const bounded = items.slice(0, MAX_PARENT_ESCALATION_BATCH);
  const first = bounded[0];
  if (!first) return '';
  const attrs = [
    'replyMode="none"',
    `matterId="${cleanAttr(first.matterId)}"`,
    `delegationId="${cleanAttr(first.delegationId)}"`,
    `escalationRevision="${first.escalationRevision}"`,
    `raisedBy="${first.raisedBy}"`,
    ...(bounded.length > 1 ? [`count="${bounded.length}"`] : []),
  ];
  const lines = bounded.map((item) =>
    [
      `- delegationId=${cleanAttr(item.delegationId)}`,
      `matter=${cleanInline(item.matterTitle, 60)}`,
      `matterId=${cleanAttr(item.matterId)}`,
      `supervisorSessionId=${cleanAttr(item.supervisorSessionId)}`,
      `childSessionId=${cleanAttr(item.childSessionId)}`,
      `escalationRevision=${item.escalationRevision}`,
      `raisedBy=${item.raisedBy}`,
      `goal=${JSON.stringify(cleanInline(item.goal, 160))}`,
      `reason=${JSON.stringify(cleanInline(item.reason, 220))}`,
    ].join(' | '),
  );
  const guidance =
    '单向升级告警（replyMode=none）：下级子事项托管任务（raisedBy=system 系统阻断 / raisedBy=agent 子主控或执行成员上报）进入 needs-human，请先由父主控承接消化并核查子主控与子会话进展，无法自行决策时再统一向上升级；本消息为单向告警勿回传，且不得因此创建新的递归子委托。';
  return `<pier-matter-escalation-alert ${attrs.join(' ')}>\n${lines.join('\n')}\n</pier-matter-escalation-alert>\n\n${guidance}`;
}
