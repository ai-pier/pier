import type { Session } from '@ai-pier/core';
import type {
  PierComposerContextPayload,
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierWebPluginHost,
} from '@ai-pier/core/plugin';

export type CoordinatorResolutionTier =
  | 'explicit'
  | 'resolver'
  | 'selected-rw'
  | 'recent-rw'
  | 'selected'
  | 'recent'
  | 'cold-start';

export type CoordinatorResolution =
  | {
      kind: 'session';
      tier: Exclude<CoordinatorResolutionTier, 'cold-start'>;
      session: Session;
    }
  | {
      kind: 'cold-start';
      tier: 'cold-start';
    };

const MAX_STATE_SUMMARY_CHARS = 240;
const MAX_SKILL_HINT_CHARS = 80;
const CJK_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/;

function isEligibleCoordinatorSession(session: Session): boolean {
  return !session.archived && session.visibility !== 'hidden';
}

function sessionTimestamp(session: Session): number {
  const parsed = Date.parse(session.updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareCoordinatorPriority(a: Session, b: Session): number {
  const onlineDiff = (b.device?.online !== false ? 1 : 0) - (a.device?.online !== false ? 1 : 0);
  if (onlineDiff !== 0) return onlineDiff;
  const ephemeralDiff = (b.ephemeral ? 0 : 1) - (a.ephemeral ? 0 : 1);
  if (ephemeralDiff !== 0) return ephemeralDiff;
  return sessionTimestamp(b) - sessionTimestamp(a);
}

function collapseSingleLine(value: string | undefined, maxChars: number): string {
  if (!value) return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxChars) return collapsed;
  return collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…';
}

export function sessionDisplayTitle(session: Session): string {
  return session.customTitle?.trim() || session.title?.trim() || session.id;
}

/**
 * Resolve the best target session for a coordinator assist request across 4 tiers:
 * 1. Explicit `targetSessionId` (if present and unarchived/visible)
 * 2. Registered coordinator resolvers in registration order (first eligible hit)
 * 3. Current selected session (preferring read-write Pier MCP), then most recently
 *    active eligible read-write session, then selected session, then most recent eligible
 * 4. Cold-start fallback when no eligible session exists
 */
export function resolveCoordinatorSession(input: {
  sessions: readonly Session[];
  selectedSessionId?: string;
  targetSessionId?: string;
  resolverCandidates?: readonly string[];
}): CoordinatorResolution {
  const eligible = input.sessions.filter(isEligibleCoordinatorSession);
  if (eligible.length === 0) {
    return { kind: 'cold-start', tier: 'cold-start' };
  }
  const byId = new Map(eligible.map((session) => [session.id, session]));

  const explicitId = input.targetSessionId?.trim();
  if (explicitId) {
    const explicit = byId.get(explicitId);
    if (explicit) return { kind: 'session', tier: 'explicit', session: explicit };
  }

  for (const rawId of input.resolverCandidates ?? []) {
    const candidateId = rawId.trim();
    if (!candidateId) continue;
    const matched = byId.get(candidateId);
    if (matched) return { kind: 'session', tier: 'resolver', session: matched };
  }

  const selectedId = input.selectedSessionId?.trim();
  const selected = selectedId ? byId.get(selectedId) : undefined;

  if (selected && selected.pierMcp === 'read-write' && selected.device?.online !== false) {
    return { kind: 'session', tier: 'selected-rw', session: selected };
  }

  const rwSessions = eligible
    .filter((session) => session.pierMcp === 'read-write')
    .sort(compareCoordinatorPriority);
  if (rwSessions.length > 0) {
    return { kind: 'session', tier: 'recent-rw', session: rwSessions[0]! };
  }

  if (selected) {
    return { kind: 'session', tier: 'selected', session: selected };
  }

  const sorted = [...eligible].sort(compareCoordinatorPriority);
  return { kind: 'session', tier: 'recent', session: sorted[0]! };
}

/**
 * Format a human-friendly, low-intrusion prompt for the coordinator composer.
 * Appends at most one concise status/capability line so the user can review and send effortlessly.
 */
export function formatCoordinatorAssistPrompt(
  request: PierCoordinatorAssistRequest,
  options: { locale?: 'zh' | 'en' } = {},
): string {
  const intent = request.intent.trim();
  if (!intent) return '';

  const summary = collapseSingleLine(request.stateSummary, MAX_STATE_SUMMARY_CHARS);
  const rawHint = collapseSingleLine(request.skillHint, MAX_SKILL_HINT_CHARS);
  const hint = rawHint && !intent.toLowerCase().includes(rawHint.toLowerCase()) ? rawHint : '';

  if (!summary && !hint) return intent;

  const isEn =
    options.locale !== undefined
      ? options.locale === 'en'
      : !CJK_PATTERN.test(`${intent} ${summary}`);

  let contextLine = '';
  if (isEn) {
    if (summary && hint) contextLine = `Current status: ${summary} (Reference: ${hint})`;
    else if (summary) contextLine = `Current status: ${summary}`;
    else contextLine = `Reference: ${hint}`;
  } else {
    if (summary && hint) contextLine = `当前状态：${summary}（参考能力：${hint}）`;
    else if (summary) contextLine = `当前状态：${summary}`;
    else contextLine = `参考能力：${hint}`;
  }

  return `${intent}\n\n${contextLine}`;
}

export function isSessionIdleForDirectSend(session: Session): boolean {
  return (
    session.device?.online !== false &&
    session.activity.state === 'idle' &&
    (!session.activity.waiting || session.activity.waiting.length === 0)
  );
}

export interface DefaultCoordinatorAssistDeps {
  sessions: readonly Session[];
  selectedSessionId?: string;
  resolverCandidates: readonly string[];
  locale?: 'zh' | 'en';
  selectSession?: (sessionId: string) => void;
  appendComposerContext?: (payload: PierComposerContextPayload) => void | Promise<void>;
  openNewSession?: PierWebPluginHost['openNewSession'];
  sendMessage?: (sessionId: string, text: string) => Promise<void>;
}

/**
 * Default SDK execution path for `configureWithCoordinator` when a host consumer
 * supplies standard workspace actions without a bespoke UI coordinator handler.
 */
export async function executeDefaultCoordinatorAssist(
  request: PierCoordinatorAssistRequest,
  deps: DefaultCoordinatorAssistDeps,
): Promise<PierCoordinatorAssistResult> {
  const promptText = formatCoordinatorAssistPrompt(request, { locale: deps.locale });
  if (!promptText) return { outcome: 'cancelled' };

  const resolved = resolveCoordinatorSession({
    sessions: deps.sessions,
    selectedSessionId: deps.selectedSessionId,
    targetSessionId: request.targetSessionId,
    resolverCandidates: deps.resolverCandidates,
  });

  if (resolved.kind === 'cold-start') {
    if (!deps.openNewSession) return { outcome: 'cancelled' };
    deps.openNewSession({
      enableMcp: true,
      ...(request.title?.trim() ? { titleHint: request.title.trim() } : {}),
      initialText: promptText,
    });
    return { outcome: 'opened-new-session', delivery: 'draft' };
  }

  const { session } = resolved;
  const sessionTitle = sessionDisplayTitle(session);
  deps.selectSession?.(session.id);

  if (
    request.delivery === 'send-if-ready' &&
    deps.sendMessage &&
    isSessionIdleForDirectSend(session)
  ) {
    try {
      await deps.sendMessage(session.id, promptText);
      return { outcome: 'routed', delivery: 'sent', sessionId: session.id, sessionTitle };
    } catch {
      // Never lose user intent: fall back to draft injection below.
    }
  }

  await deps.appendComposerContext?.({
    sessionId: session.id,
    text: promptText,
    focus: true,
  });
  return { outcome: 'routed', delivery: 'draft', sessionId: session.id, sessionTitle };
}
