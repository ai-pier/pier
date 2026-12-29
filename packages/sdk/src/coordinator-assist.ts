import type { Session } from '@ai-pier/core';
import type {
  PierComposerContextPayload,
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierCoordinatorAssistTargetScope,
  PierCoordinatorCandidateFilter,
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

export interface SensitiveSecretMatch {
  matched: boolean;
  kind?: string;
}

const MAX_STATE_SUMMARY_CHARS = 240;
const MAX_SKILL_HINT_CHARS = 80;
const MAX_TARGET_LABEL_CHARS = 80;
const CJK_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/;

const SECRET_TOKEN_PATTERNS: ReadonlyArray<{ kind: string; regex: RegExp }> = [
  {
    kind: 'private-key',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/i,
  },
  {
    kind: 'anthropic-api-key',
    regex: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/,
  },
  {
    kind: 'openai-api-key',
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
  },
  {
    kind: 'stripe-key',
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  },
  {
    kind: 'github-token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/,
  },
  {
    kind: 'gitlab-token',
    regex: /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  },
  {
    kind: 'slack-token',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
  },
  {
    kind: 'aws-access-key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    kind: 'google-api-key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    kind: 'jwt-token',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    kind: 'bearer-token',
    regex: /\bBearer\s+(?!\$\{[A-Za-z_][A-Za-z0-9_]*\})(?!<[^>]+>)[A-Za-z0-9._~+/=-]{12,}\b/i,
  },
];

export const ADMIN_ONLY_COORDINATOR_CAPABILITIES: ReadonlySet<string> = new Set([
  'workspace.settings',
  'plugins',
  'providers',
]);

const SECRET_ASSIGNMENT_PATTERN =
  /(?:^|[^A-Za-z0-9_])(?:["'])?(?:feishu[\s_-]?app[\s_-]?secret|app[\s_-]?secret|api[\s_-]?key|access[\s_-]?token|client[\s_-]?secret|secret[\s_-]?key|bot[\s_-]?token|private[\s_-]?key|auth[\s_-]?token|refresh[\s_-]?token|bearer[\s_-]?token|webhook[\s_-]?secret|signing[\s_-]?secret|session[\s_-]?token|personal[\s_-]?access[\s_-]?token)(?:["'])?\s*(?:=|:|：)\s*(?:["']([^"'\r\n]{8,})["']|([^\s"',;}\])]{8,}))/gi;

const GENERIC_TOKEN_ASSIGNMENT_PATTERN =
  /(?:^|[^A-Za-z0-9_-])(?:(["'])token\1|token)\s*(=|:|：)\s*(?:(["'])([^"'\r\n]{8,})\3|([^\s"',;}\])，。！？；、]{8,}))/gi;

const SECRET_QUERY_PARAM_PATTERN =
  /[?&](?:access[_-]?token|api[_-]?key|private[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|secret[_-]?key|token|secret)=([^\s&"'<>]{8,})/gi;

const SECRET_CLI_FLAG_PATTERN =
  /(?:^|\s)--(?:feishu-app-secret|app-secret|api-key|access-token|client-secret|secret-key|auth-token|private-key|webhook-secret|token)(?:=|\s+)(?:["']([^"'\r\n]{8,})["']|([^\s"']{8,}))/gi;

const PLACEHOLDER_SECRET_PATTERN =
  /^(?:x{4,}|\*{4,}|0{4,}|your[_-]?.*|example[_-]?.*|placeholder|redacted|changeme|dummy|test[_-]?only|disabled|required|optional|configured|unset|null|none|true|false)$/i;

const GENERIC_TOKEN_CHARSET_PATTERN = /^[A-Za-z0-9._~+/=-]{8,}$/;
const DIGITS_ONLY_PATTERN = /^\d+$/;

function isNonPlaceholderSecretValue(raw: string): boolean {
  const value = raw.trim();
  if (value.length < 8) return false;
  if (value.startsWith('$') || value.startsWith('<')) return false;
  if (PLACEHOLDER_SECRET_PATTERN.test(value)) return false;
  return true;
}

function isLikelyGenericTokenValue(raw: string, explicitAssignment: boolean): boolean {
  const value = raw.trim().replace(/\.+$/, '');
  if (!isNonPlaceholderSecretValue(value)) return false;
  if (!GENERIC_TOKEN_CHARSET_PATTERN.test(value)) return false;
  if (DIGITS_ONLY_PATTERN.test(value)) return false;
  if (explicitAssignment) return true;
  // For prose-like `token: <value>` / `token： <value>`, require credential-like shape
  // (digit, token delimiter/symbol, mixed case, or long opaque string) to avoid false
  // positives on ordinary English words like "Token: configure usage limits".
  const hasDigit = /\d/.test(value);
  const hasSymbol = /[._~+/=-]/.test(value);
  const hasMixedCase = /[a-z]/.test(value) && /[A-Z]/.test(value);
  return hasDigit || hasSymbol || hasMixedCase || value.length >= 20;
}

/**
 * Detect common plaintext API keys, tokens, private keys, and explicit secret
 * key/value assignments before routing text through coordinator assist.
 */
export function detectSensitiveSecret(text: string): SensitiveSecretMatch {
  if (!text || typeof text !== 'string') return { matched: false };

  for (const { kind, regex } of SECRET_TOKEN_PATTERNS) {
    if (regex.test(text)) {
      return { matched: true, kind };
    }
  }

  for (const match of text.matchAll(SECRET_ASSIGNMENT_PATTERN)) {
    const value = match[1] ?? match[2];
    if (value && isNonPlaceholderSecretValue(value)) {
      return { matched: true, kind: 'secret-assignment' };
    }
  }

  for (const match of text.matchAll(GENERIC_TOKEN_ASSIGNMENT_PATTERN)) {
    const keyQuoted = Boolean(match[1]);
    const sep = match[2];
    const valueQuoted = Boolean(match[3]);
    const value = match[4] ?? match[5];
    const explicitAssignment = sep === '=' || keyQuoted || valueQuoted;
    if (value && isLikelyGenericTokenValue(value, explicitAssignment)) {
      return { matched: true, kind: 'token-assignment' };
    }
  }

  for (const match of text.matchAll(SECRET_QUERY_PARAM_PATTERN)) {
    const value = match[1];
    if (value && isNonPlaceholderSecretValue(value)) {
      return { matched: true, kind: 'secret-query-param' };
    }
  }

  for (const match of text.matchAll(SECRET_CLI_FLAG_PATTERN)) {
    const value = match[1] ?? match[2];
    if (value && isNonPlaceholderSecretValue(value)) {
      return { matched: true, kind: 'secret-cli-flag' };
    }
  }

  return { matched: false };
}

/**
 * Scan every user/plugin-supplied text field of an assist request plus an
 * optional assembled final prompt so secrets cannot bypass blocking via
 * `stateSummary`, `skillHint`, or `title`.
 */
export function detectSensitiveSecretInRequest(
  request: Pick<PierCoordinatorAssistRequest, 'intent' | 'stateSummary' | 'skillHint' | 'title'>,
  formattedPrompt?: string,
): SensitiveSecretMatch {
  const fields = [
    request.intent,
    request.stateSummary,
    request.skillHint,
    request.title,
    formattedPrompt,
  ];
  for (const field of fields) {
    if (!field) continue;
    const hit = detectSensitiveSecret(field);
    if (hit.matched) return hit;
  }
  return { matched: false };
}

export function isEligibleCoordinatorSession(
  session: Session,
  options: {
    targetScope?: PierCoordinatorAssistTargetScope;
    candidateFilters?: readonly PierCoordinatorCandidateFilter[];
  } = {},
): boolean {
  if (session.archived || session.visibility === 'hidden') return false;
  if (session.device?.online === false) return false;
  if (options.targetScope === 'hub-local' && session.device) return false;
  if (options.candidateFilters) {
    for (const filter of options.candidateFilters) {
      try {
        if (!filter(session)) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * Only explicitly targeted or plugin-resolved active coordinators may auto-send
 * via `send-if-ready`. Generic session fallbacks always stay in draft mode so
 * unrelated coding sessions are never interrupted without confirmation.
 */
export function canDirectSendForTier(tier: CoordinatorResolutionTier): boolean {
  return tier === 'explicit' || tier === 'resolver';
}

function sessionTimestamp(session: Session): number {
  const parsed = Date.parse(session.updatedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareCoordinatorPriority(a: Session, b: Session): number {
  const localDiff = (b.device ? 0 : 1) - (a.device ? 0 : 1);
  if (localDiff !== 0) return localDiff;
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
 * 1. Explicit `targetSessionId` (if eligible; skips global plugin resolvers)
 * 2. Registered coordinator resolvers in registration order (first eligible hit)
 * 3. Current selected session (preferring read-write Pier MCP), then most recently
 *    active eligible read-write session, then selected session, then most recent eligible
 * 4. Cold-start fallback when no eligible session exists
 *
 * Offline devices, archived/hidden sessions, sessions outside `targetScope`, and
 * plugin-excluded sessions (e.g. archived bindings or managed child sessions) are
 * filtered out up front before priority ranking.
 */
export function resolveCoordinatorSession(input: {
  sessions: readonly Session[];
  selectedSessionId?: string;
  targetSessionId?: string;
  targetScope?: PierCoordinatorAssistTargetScope;
  resolverCandidates?: readonly string[];
  candidateFilters?: readonly PierCoordinatorCandidateFilter[];
}): CoordinatorResolution {
  const eligible = input.sessions.filter((session) =>
    isEligibleCoordinatorSession(session, {
      targetScope: input.targetScope,
      candidateFilters: input.candidateFilters,
    }),
  );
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

  if (selected && selected.pierMcp === 'read-write') {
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
 * Appends at most one concise status/scope/capability line so the user can review
 * and send effortlessly while giving the coordinator an explicit host target to verify.
 */
export function formatCoordinatorAssistPrompt(
  request: PierCoordinatorAssistRequest,
  options: { locale?: 'zh' | 'en'; targetLabel?: string } = {},
): string {
  const intent = request.intent.trim();
  if (!intent) return '';

  const summary = collapseSingleLine(request.stateSummary, MAX_STATE_SUMMARY_CHARS);
  const rawHint = collapseSingleLine(request.skillHint, MAX_SKILL_HINT_CHARS);
  const hint = rawHint && !intent.toLowerCase().includes(rawHint.toLowerCase()) ? rawHint : '';
  const targetLabel = collapseSingleLine(options.targetLabel, MAX_TARGET_LABEL_CHARS);

  if (!summary && !hint && !targetLabel) return intent;

  const isEn =
    options.locale !== undefined
      ? options.locale === 'en'
      : !CJK_PATTERN.test(`${intent} ${summary}`);

  let statusLine = '';
  if (isEn) {
    if (summary && hint) statusLine = `Current status: ${summary} (Reference: ${hint})`;
    else if (summary) statusLine = `Current status: ${summary}`;
    else if (hint) statusLine = `Reference: ${hint}`;
  } else {
    if (summary && hint) statusLine = `当前状态：${summary}（参考能力：${hint}）`;
    else if (summary) statusLine = `当前状态：${summary}`;
    else if (hint) statusLine = `参考能力：${hint}`;
  }

  const targetPart = targetLabel
    ? isEn
      ? `Target workspace: ${targetLabel}`
      : `目标设备/工作区：${targetLabel}`
    : '';
  const contextLine = [targetPart, statusLine].filter(Boolean).join(' · ');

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
  candidateFilters?: readonly PierCoordinatorCandidateFilter[];
  principalRole?: 'admin' | 'user';
  locale?: 'zh' | 'en';
  targetLabel?: string;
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
  const trimmedIntent = request.intent.trim();
  if (!trimmedIntent) return { outcome: 'cancelled' };

  if (detectSensitiveSecretInRequest({ ...request, intent: trimmedIntent }).matched) {
    return { outcome: 'cancelled', reason: 'secret-blocked' };
  }

  if (
    deps.principalRole === 'user' &&
    ADMIN_ONLY_COORDINATOR_CAPABILITIES.has(request.capability.trim())
  ) {
    return { outcome: 'cancelled', reason: 'restricted' };
  }

  // Host locks delivery before consulting resolver/candidate state.
  const requestedDelivery: 'draft' | 'send-if-ready' =
    request.delivery === 'send-if-ready' ? 'send-if-ready' : 'draft';

  const promptText = formatCoordinatorAssistPrompt(
    { ...request, intent: trimmedIntent },
    { locale: deps.locale, targetLabel: deps.targetLabel },
  );
  if (!promptText) return { outcome: 'cancelled' };
  if (detectSensitiveSecretInRequest({ ...request, intent: trimmedIntent }, promptText).matched) {
    return { outcome: 'cancelled', reason: 'secret-blocked' };
  }

  const explicitTargetId = request.targetSessionId?.trim();
  const openStandaloneSession = (): PierCoordinatorAssistResult => {
    if (!deps.openNewSession) {
      return { outcome: 'cancelled', reason: 'unavailable' };
    }
    deps.openNewSession({
      enableMcp: true,
      standalone: true,
      ...(request.title?.trim() ? { titleHint: request.title.trim() } : {}),
      ...(request.targetScope === 'hub-local' ? { deviceId: '' } : {}),
      initialText: promptText,
    });
    return { outcome: 'opened-new-session', delivery: 'draft' };
  };

  // Default path: without an explicit targetSessionId, always open a standalone
  // setup session instead of guessing or polluting an existing coordinator.
  if (!explicitTargetId) {
    return openStandaloneSession();
  }

  const explicitSession = deps.sessions.find(
    (session) =>
      session.id === explicitTargetId &&
      isEligibleCoordinatorSession(session, {
        targetScope: request.targetScope,
        candidateFilters: deps.candidateFilters,
      }),
  );
  if (!explicitSession) {
    return openStandaloneSession();
  }

  const session = explicitSession;
  const tier: CoordinatorResolutionTier = 'explicit';
  const sessionTitle = sessionDisplayTitle(session);
  const effectiveDelivery =
    requestedDelivery === 'send-if-ready' &&
    canDirectSendForTier(tier) &&
    deps.principalRole !== 'user'
      ? 'send-if-ready'
      : 'draft';

  if (
    effectiveDelivery === 'send-if-ready' &&
    deps.sendMessage &&
    isSessionIdleForDirectSend(session)
  ) {
    deps.selectSession?.(session.id);
    try {
      await deps.sendMessage(session.id, promptText);
      return { outcome: 'routed', delivery: 'sent', sessionId: session.id, sessionTitle };
    } catch {
      // Fall through to draft injection only when appendComposerContext is available.
    }
  }

  if (!deps.appendComposerContext) {
    return { outcome: 'cancelled', reason: 'unavailable' };
  }

  deps.selectSession?.(session.id);
  await deps.appendComposerContext({
    sessionId: session.id,
    text: promptText,
    focus: true,
  });
  return { outcome: 'routed', delivery: 'draft', sessionId: session.id, sessionTitle };
}
