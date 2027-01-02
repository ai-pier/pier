import type { AttentionSnapshot, Detail, PierEvent } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginSubject,
  SessionTopologyInfo,
} from '@ai-pier/core/plugin';
import { isDefinitiveAccessDeniedError, isTransientCollectorError } from './escalation-card.ts';
import type { MattersRoutingEvidenceResponse } from './matters-client.ts';
import { CAPTAIN_DEFAULT_OWNER_ID, type CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import type { CaptainStore } from './store/contract.ts';
import { isEscalationEventType } from './triage-pipeline.ts';

export interface CollectorRetryPolicy {
  maxRetries?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  maxResubscribeCycles?: number;
  resubscribeBaseDelayMs?: number;
  bootReadyDelayMs?: number;
}

export function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve(true);
      },
      Math.max(0, ms),
    );
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export const WATCHED_EVENT_TYPES: readonly string[] = [
  'turn.started',
  'turn.completed',
  'turn.failed',
  'session.failed',
  'approval.requested',
  'approval.resolved',
  'message.added',
  'transcript.changed',
  'session.updated',
  'session.activity',
  'session.discovered',
  'plugin.matters.delegation.escalated',
  'plugin.matters.delegation.completed',
  'plugin.matters.delegation.cancelled',
  'plugin.matters.matter.escalated',
  'matter.escalated',
  'delegation.completed',
  'delegation.cancelled',
];

export function delegationTerminalStatus(eventType: string): 'completed' | 'cancelled' | undefined {
  if (eventType === 'plugin.matters.delegation.completed' || eventType === 'delegation.completed') {
    return 'completed';
  }
  if (eventType === 'plugin.matters.delegation.cancelled' || eventType === 'delegation.cancelled') {
    return 'cancelled';
  }
  return undefined;
}

export function isOriginProgressSignalEvent(event: PierEvent): boolean {
  if (event.type.startsWith('plugin.captain.')) return false;
  if (
    event.type === 'turn.started' ||
    event.type === 'approval.resolved' ||
    event.type === 'message.added' ||
    event.type === 'transcript.changed' ||
    event.type === 'session.updated'
  ) {
    return true;
  }
  if (event.type === 'session.activity') {
    const state = event.activity?.state;
    return state !== 'waiting-approval' && state !== 'waiting-input';
  }
  return false;
}

export function isTurnOutcomeEvent(event: PierEvent): boolean {
  return (
    event.type === 'turn.completed' ||
    event.type === 'turn.failed' ||
    event.type === 'session.failed'
  );
}

export function isRelevantCollectorEvent(event: PierEvent): boolean {
  if (event.type.startsWith('plugin.captain.')) return false;
  if (isEscalationEventType(event.type)) return true;
  if (event.source === 'plugin') return false;
  if (
    event.type === 'turn.completed' ||
    event.type === 'turn.failed' ||
    event.type === 'session.failed' ||
    event.type === 'approval.requested'
  ) {
    return true;
  }
  if (event.type === 'session.activity' || event.type === 'session.discovered') {
    const state = event.activity?.state;
    return state === 'waiting-approval' || state === 'waiting-input';
  }
  return false;
}

export function resolveTargetSessionId(event: PierEvent): string | undefined {
  if (isEscalationEventType(event.type)) {
    const supervisorId =
      event.payload && typeof event.payload.supervisorSessionId === 'string'
        ? event.payload.supervisorSessionId.trim()
        : '';
    if (supervisorId) return supervisorId;
  }
  return event.sessionId?.trim() || undefined;
}

export function resolveNonEscalationSourceTurnId(event: PierEvent, detail: Detail): string {
  const payloadTurnId =
    event.payload && typeof event.payload.turnId === 'string' ? event.payload.turnId : undefined;
  const baseTurnId = event.turnId || payloadTurnId || detail.turns?.at(-1)?.id;

  const activityState = event.activity?.state ?? detail.session?.activity?.state;
  if (event.type === 'approval.requested' || activityState === 'waiting-approval') {
    const approvalKey =
      detail.approvals?.find((a) => !a.outcome)?.key ?? detail.approvals?.[0]?.key;
    return `approval:${approvalKey || baseTurnId || event.cursor}`;
  }
  if (
    activityState === 'waiting-input' ||
    (detail.pendingQuestions && detail.pendingQuestions.length > 0)
  ) {
    const questionKey = detail.pendingQuestions?.[0]?.key;
    return `input:${questionKey || baseTurnId || event.cursor}`;
  }

  return baseTurnId || `cursor:${event.cursor}`;
}

export type SessionDetailReadResult =
  | { status: 'ok'; detail: Detail }
  | { status: 'denied' }
  | { status: 'unavailable' };

export type AttentionReadResult =
  | { status: 'ok'; snapshot: AttentionSnapshot }
  | { status: 'denied' };

export interface EscalationRoutingInfo {
  matterId: string;
  matterTitle: string;
  ancestorGroupIds: readonly string[];
}

export interface ActiveMatterCoordinatorEvidence {
  matterId: string;
  title: string;
  hasActiveCoordinator: boolean;
  activeCoordinatorSessionId?: string;
}

const INLINE_THINK_BLOCK_RE =
  /<(?:think|thinking|thought)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought)>/gi;
const UNCLOSED_THINK_BLOCK_RE = /<(?:think|thinking|thought)\b[^>]*>[\s\S]*$/i;

function stripInlineThinkingMarkup(raw: string): string {
  return raw.replace(INLINE_THINK_BLOCK_RE, '').replace(UNCLOSED_THINK_BLOCK_RE, '').trim();
}

export function isVisibleAssistantReplyMessage(msg: {
  id?: string;
  role: string;
  text?: string;
  provisional?: boolean;
  phase?: string;
  presentation?: { kind?: string };
}): boolean {
  if (msg.role !== 'assistant' || msg.provisional) return false;
  // Exclude internal reasoning, tool cards, plans, notices, and intermediate commentary.
  if (msg.presentation || msg.phase === 'commentary') return false;
  if (typeof msg.id === 'string' && msg.id.endsWith('/reasoning')) return false;
  return typeof msg.text === 'string' && msg.text.trim().length > 0;
}

export function extractAssistantTextForTurn(
  messages: readonly {
    id?: string;
    role: string;
    text?: string;
    turnId?: string;
    provisional?: boolean;
    phase?: string;
    presentation?: { kind?: string };
  }[],
  turnId?: string,
  options?: { strictTurn?: boolean },
): string {
  if (turnId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg && msg.turnId === turnId && isVisibleAssistantReplyMessage(msg)) {
        const cleaned = stripInlineThinkingMarkup(msg.text!);
        if (cleaned) return cleaned;
      }
    }
    if (options?.strictTurn) return '';
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg) continue;
    if (options?.strictTurn && msg.role === 'user') break;
    if (isVisibleAssistantReplyMessage(msg)) {
      const cleaned = stripInlineThinkingMarkup(msg.text!);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

export function resolveDeferredChildSummary(params: {
  assistantText: string;
  isFailure: boolean;
  parentMatterTitle: string;
  failureDetail?: string;
}): string {
  const trimmed = params.assistantText.trim();
  if (trimmed) return trimmed;
  if (!params.isFailure) return '';
  const cleanFailure = sanitizeProjectionText(params.failureDetail, 160, '');
  return cleanFailure
    ? `子事项执行异常中断（${cleanFailure}），已交由活跃父事项「${params.parentMatterTitle}」统筹恢复。`
    : `子事项执行异常中断，已交由活跃父事项「${params.parentMatterTitle}」统筹恢复。`;
}

function findGroupTopologyMetadata(
  ownerTopology: ReadonlyMap<string, SessionTopologyInfo>,
  matterId: string,
): { groupTitle?: string; ancestorGroupIds: readonly string[] } | undefined {
  let fallback: SessionTopologyInfo | undefined;
  for (const info of ownerTopology.values()) {
    if (info.groupId !== matterId) continue;
    if (info.role === 'lead' && !info.isManagedChild) {
      return {
        groupTitle: info.groupTitle,
        ancestorGroupIds: info.ancestorGroupIds ?? [],
      };
    }
    fallback ??= info;
  }
  if (!fallback) return undefined;
  return {
    groupTitle: fallback.groupTitle,
    ancestorGroupIds: fallback.ancestorGroupIds ?? [],
  };
}

/**
 * ACL-scoped host reads for `CaptainUpstreamCollector`.
 * Strictly distinguishes definitive permission denials (401/403) from transient
 * unavailability (5xx, startup 404, timeout, broker detach, network errors), rethrowing
 * transient failures so the collector blocks cursor advancement and retries with backoff.
 */
export class CollectorHostReader {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;

  constructor(host: PierPluginServerHost, store: CaptainStore) {
    this.host = host;
    this.store = store;
  }

  async listCaptainsByOwner(): Promise<Map<string, CaptainInstance[]>> {
    const workspaceId = this.host.workspace().id;
    const captains = await this.store.listCaptains({ workspaceId });
    const byOwner = new Map<string, CaptainInstance[]>();
    for (const c of captains) {
      const list = byOwner.get(c.ownerId) ?? [];
      list.push(c);
      byOwner.set(c.ownerId, list);
    }
    return byOwner;
  }

  async resolveOwnerSubject(
    ownerId: string,
    preferredCaptain: CaptainInstance | undefined,
    ownerCaptains: readonly CaptainInstance[],
  ): Promise<PluginSubject> {
    if (preferredCaptain) {
      const persisted = await this.store.getSubject(preferredCaptain.id);
      if (persisted?.subject) return persisted.subject;
    }
    for (const c of ownerCaptains) {
      if (preferredCaptain && c.id === preferredCaptain.id) continue;
      const persisted = await this.store.getSubject(c.id);
      if (persisted?.subject) return persisted.subject;
    }
    return {
      id: ownerId,
      role: ownerId === CAPTAIN_DEFAULT_OWNER_ID ? 'admin' : 'user',
    };
  }

  async readOwnerTopology(
    subject: PluginSubject,
  ): Promise<ReadonlyMap<string, SessionTopologyInfo> | undefined> {
    if (typeof this.host.readSessionTopology !== 'function') return undefined;
    try {
      return await this.host.readSessionTopology({
        principal: { id: subject.id, role: subject.role },
      });
    } catch (error) {
      if (isDefinitiveAccessDeniedError(error)) return undefined;
      if (isTransientCollectorError(error)) {
        console.warn(
          '[pier.captain] Collector topology read transiently unavailable:',
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      }
      console.warn(
        '[pier.captain] Collector topology read failed; failing closed:',
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }
  }

  async canSubjectReadMatter(subject: PluginSubject, matterId: string): Promise<boolean> {
    if (this.host.workspace().sessionGroupingPluginId !== 'matters') return true;
    try {
      const evidence = await this.host.requestAs<MattersRoutingEvidenceResponse>(subject, {
        origin: 'automation',
        method: 'GET',
        url: `/api/matters/routing-evidence?matterIds=${encodeURIComponent(matterId)}&limit=1`,
      });
      return evidence.candidates.some((c) => c.matterId === matterId);
    } catch (error) {
      if (isDefinitiveAccessDeniedError(error)) {
        return false;
      }
      if (isTransientCollectorError(error)) {
        console.warn(
          '[pier.captain] Collector matter ACL check transiently unavailable:',
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      }
      console.warn(
        '[pier.captain] Collector matter ACL check failed; failing closed:',
        error instanceof Error ? error.message : String(error),
      );
      return false;
    }
  }

  /**
   * Verify which candidate ancestor matters are currently readable, `active`, and backed
   * by at least one live non-handed-over coordinator via `/api/matters/routing-evidence`.
   * Returns `undefined` when the workspace uses a non-Matters grouping plugin so callers
   * can rely purely on generic `SessionTopologyInfo`.
   */
  async readActiveManagedMatters(
    subject: PluginSubject,
    matterIds: readonly string[],
  ): Promise<ReadonlyMap<string, ActiveMatterCoordinatorEvidence> | undefined> {
    if (this.host.workspace().sessionGroupingPluginId !== 'matters') return undefined;
    const uniqueIds = [...new Set(matterIds.map((id) => id.trim()).filter(Boolean))];
    if (!uniqueIds.length) return new Map();

    try {
      const limit = Math.max(1, Math.min(20, uniqueIds.length));
      const evidence = await this.host.requestAs<MattersRoutingEvidenceResponse>(subject, {
        origin: 'automation',
        method: 'GET',
        url: `/api/matters/routing-evidence?matterIds=${encodeURIComponent(uniqueIds.join(','))}&limit=${limit}`,
      });
      const result = new Map<string, ActiveMatterCoordinatorEvidence>();
      for (const candidate of evidence.candidates ?? []) {
        if (!candidate?.matterId) continue;
        const hasCountField = typeof candidate.coordinatorCount === 'number';
        const hasActiveCoordinator = hasCountField
          ? candidate.coordinatorCount > 0 && candidate.status !== 'unavailable'
          : candidate.status !== 'unavailable' && candidate.activeCoordinatorSessionId !== null;
        result.set(candidate.matterId, {
          matterId: candidate.matterId,
          title: candidate.title || candidate.matterId,
          hasActiveCoordinator,
          ...(candidate.activeCoordinatorSessionId && {
            activeCoordinatorSessionId: candidate.activeCoordinatorSessionId,
          }),
        });
      }
      return result;
    } catch (error) {
      if (isDefinitiveAccessDeniedError(error)) {
        return new Map();
      }
      if (isTransientCollectorError(error)) {
        console.warn(
          '[pier.captain] Collector parent matter evidence read transiently unavailable:',
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      }
      console.warn(
        '[pier.captain] Collector parent matter evidence read failed; degrading to direct capture:',
        error instanceof Error ? error.message : String(error),
      );
      return new Map();
    }
  }

  async readAuthorizedSessionDetail(
    subject: PluginSubject,
    sessionId: string,
    options: { allowUnavailable: boolean },
  ): Promise<SessionDetailReadResult> {
    try {
      const detail = await this.host.requestAs<Detail>(subject, {
        origin: 'automation',
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}?turns=4`,
      });
      return { status: 'ok', detail };
    } catch (error) {
      if (isDefinitiveAccessDeniedError(error)) {
        return { status: 'denied' };
      }
      if (options.allowUnavailable) {
        console.warn(
          '[pier.captain] Collector escalation session detail unavailable; falling back to attention/event metadata:',
          error instanceof Error ? error.message : String(error),
        );
        return { status: 'unavailable' };
      }
      if (isTransientCollectorError(error)) {
        console.warn(
          '[pier.captain] Collector session read transiently unavailable:',
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      }
      console.warn(
        '[pier.captain] Collector session read failed; failing closed:',
        error instanceof Error ? error.message : String(error),
      );
      return { status: 'denied' };
    }
  }

  async fetchAttention(subject: PluginSubject): Promise<AttentionReadResult> {
    try {
      const snapshot = await this.host.requestAs<AttentionSnapshot>(subject, {
        origin: 'automation',
        method: 'GET',
        url: '/api/attention',
      });
      return { status: 'ok', snapshot };
    } catch (error) {
      if (isDefinitiveAccessDeniedError(error)) {
        return { status: 'denied' };
      }
      if (isTransientCollectorError(error)) {
        console.warn(
          '[pier.captain] Collector attention read transiently unavailable:',
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      }
      console.warn(
        '[pier.captain] Collector attention read failed; failing closed:',
        error instanceof Error ? error.message : String(error),
      );
      return { status: 'denied' };
    }
  }

  resolveEscalationRouting(params: {
    ownerTopology: ReadonlyMap<string, SessionTopologyInfo>;
    targetSessionId: string;
    fallbackMatterId?: string;
    fallbackMatterTitle?: string;
    fromAttention: boolean;
  }): EscalationRoutingInfo | undefined {
    const { ownerTopology, targetSessionId, fallbackMatterId, fallbackMatterTitle, fromAttention } =
      params;
    const topo = ownerTopology.get(targetSessionId);
    if (
      topo &&
      topo.role === 'lead' &&
      !topo.isManagedChild &&
      topo.groupId &&
      (!fallbackMatterId || topo.groupId === fallbackMatterId)
    ) {
      return {
        matterId: topo.groupId,
        matterTitle: topo.groupTitle || fallbackMatterTitle || topo.groupId,
        ancestorGroupIds: topo.ancestorGroupIds ?? [],
      };
    }

    const matterId = fallbackMatterId || topo?.groupId;
    if (!matterId) return undefined;
    const groupMeta = findGroupTopologyMetadata(ownerTopology, matterId);
    if (
      !groupMeta &&
      !fromAttention &&
      this.host.workspace().sessionGroupingPluginId !== 'matters'
    ) {
      return undefined;
    }
    return {
      matterId,
      matterTitle: groupMeta?.groupTitle || fallbackMatterTitle || matterId,
      ancestorGroupIds: groupMeta?.ancestorGroupIds ?? [],
    };
  }
}
