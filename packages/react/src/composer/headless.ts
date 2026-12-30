import {
  replyImageLimits,
  sessionMentionLimits,
  type ModelServiceTier,
  type PermissionMode,
  type Question,
  type ReplyImage,
  type ReplySettings,
  type Session,
  type SessionMention,
  type TurnDelivery,
} from '@ai-pier/core';
import { makeUuid, type PierLocale } from '../primitives/shared.ts';

export interface ActiveMentionRange {
  start: number;
  end: number;
  query: string;
}

export interface ComposerImageItem {
  id: string;
  name: string;
  size: number;
  mediaType: ReplyImage['mediaType'];
  data: string;
  previewUrl: string;
}

export const SUPPORTED_COMPOSER_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const ACCEPT_COMPOSER_IMAGES = [...SUPPORTED_COMPOSER_IMAGE_TYPES].join(',');

const PRE_AT_ALLOWED = /^[\s，。！？、；：（）()【】[\]「」《》“”"'.,!?;:\-/]$/;

/** Detect an active `@query` token directly preceding the caret. */
export function findActiveMentionQuery(text: string, caret: number): ActiveMentionRange | null {
  if (caret <= 0 || caret > text.length) return null;
  const maxLookback = 48;
  const floor = Math.max(0, caret - maxLookback);
  for (let i = caret - 1; i >= floor; i--) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r' || /\s/.test(ch)) return null;
    if (ch === '@') {
      if (i > 0 && !PRE_AT_ALLOWED.test(text[i - 1])) return null;
      return { start: i, end: caret, query: text.slice(i + 1, caret) };
    }
  }
  return null;
}

export function cleanMentionTitle(raw: string, locale: PierLocale = 'zh'): string {
  const fallback = locale === 'en' ? 'Untitled Session' : '未命名会话';
  return (raw || fallback)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, sessionMentionLimits.titleChars);
}

/** Insert `@<title> ` at the active mention range (or caret) and return updated text and caret. */
export function insertMentionIntoText(
  text: string,
  range: ActiveMentionRange | null,
  caret: number,
  title: string,
  locale: PierLocale = 'zh',
): { nextText: string; nextCaret: number } {
  const token = `@${cleanMentionTitle(title, locale)} `;
  if (range) {
    const before = text.slice(0, range.start);
    const after = text.slice(range.end);
    return {
      nextText: before + token + after,
      nextCaret: before.length + token.length,
    };
  }
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const after = text.slice(safeCaret);
  const spacer = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  return {
    nextText: before + spacer + token + after,
    nextCaret: before.length + spacer.length + token.length,
  };
}

function sharedPrefixLength(a: string, b: string): number {
  const la = a.trim().toLowerCase();
  const lb = b.trim().toLowerCase();
  const limit = Math.min(la.length, lb.length);
  let n = 0;
  while (n < limit && la[n] === lb[n]) n++;
  return n;
}

export interface MentionRankContext {
  query: string;
  excludeSessionId?: string;
  currentTitle?: string;
  currentCwd?: string;
  currentDeviceId?: string;
  selectedIds?: ReadonlySet<string>;
  limit?: number;
}

/** Rank candidate sessions for inline `@` autocomplete. */
export function rankMentionCandidates(
  sessions: readonly Session[],
  context: MentionRankContext,
): Session[] {
  const needle = context.query.trim().toLowerCase();
  const scored: Array<{ session: Session; score: number }> = [];
  for (const s of sessions) {
    if (s.id === context.excludeSessionId) continue;
    const title = s.title || s.id;
    const deviceName = s.device?.name ?? '';
    const runtimeLabel = s.agentLabel || s.agent;

    if (needle) {
      const hit = [title, s.cwd, s.id, deviceName, runtimeLabel].some((field) =>
        String(field).toLowerCase().includes(needle),
      );
      if (!hit) continue;
    }

    let score = 0;
    if (needle) {
      const lowerTitle = title.toLowerCase();
      if (lowerTitle.startsWith(needle)) score += 90;
      else if (lowerTitle.includes(needle)) score += 60;
      else score += 20;
    }
    if (context.currentTitle && sharedPrefixLength(context.currentTitle, title) >= 3) {
      score += 65;
    }
    if (context.currentCwd && s.cwd && s.cwd === context.currentCwd) {
      score += 35;
    }
    if (
      s.activity?.state === 'running' ||
      s.activity?.state === 'waiting-approval' ||
      s.activity?.state === 'waiting-input'
    ) {
      score += 22;
    }
    if ((s.device?.id ?? '') === (context.currentDeviceId ?? '')) {
      score += 12;
    }
    if (s.pierMcp) score += 8;
    if (context.selectedIds?.has(s.id)) score -= 40;

    scored.push({ session: s, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.session.updatedAt || '').localeCompare(a.session.updatedAt || '');
  });
  return scored.slice(0, context.limit ?? 12).map((item) => item.session);
}

export function sessionToMention(session: Session, locale: PierLocale = 'zh'): SessionMention {
  return {
    sessionId: session.id,
    title: cleanMentionTitle(session.title || session.id, locale),
    agent: session.agent,
    ...(session.device?.name && { deviceName: session.device.name }),
    ...(session.cwd && { cwd: session.cwd }),
    mode: 'auto',
  };
}

/** Add a mention to an existing list while deduplicating and enforcing protocol count limits. */
export function addMentionItem(
  existing: readonly SessionMention[],
  target: Session,
  locale: PierLocale = 'zh',
): SessionMention[] {
  if (existing.some((item) => item.sessionId === target.id)) return [...existing];
  return [...existing, sessionToMention(target, locale)].slice(0, sessionMentionLimits.count);
}

/** Validate candidate image files against Pier image upload limits. */
export function validateComposerImages(
  existing: readonly Pick<ComposerImageItem, 'size'>[],
  files: readonly File[],
  locale: PierLocale = 'zh',
): void {
  if (files.some((f) => !SUPPORTED_COMPOSER_IMAGE_TYPES.has(f.type))) {
    throw new Error(
      locale === 'en'
        ? 'Please select PNG, JPEG, WebP, or GIF images.'
        : '请选择 PNG、JPEG、WebP 或 GIF 图片。',
    );
  }
  if (existing.length + files.length > replyImageLimits.count) {
    throw new Error(
      locale === 'en'
        ? `Up to ${replyImageLimits.count} images can be attached per message.`
        : `一次最多附带 ${replyImageLimits.count} 张图片。`,
    );
  }
  if (files.some((f) => !f.size || f.size > replyImageLimits.bytesPerImage)) {
    const maxMb = replyImageLimits.bytesPerImage / (1024 * 1024);
    throw new Error(
      locale === 'en'
        ? `Each image must be non-empty and at most ${maxMb} MiB.`
        : `每张图片须大于 0 且不超过 ${maxMb} MiB。`,
    );
  }
  const totalBytes = [...existing, ...files].reduce((sum, item) => sum + item.size, 0);
  if (totalBytes > replyImageLimits.totalBytes) {
    const totalMb = replyImageLimits.totalBytes / (1024 * 1024);
    throw new Error(
      locale === 'en'
        ? `Total image size must not exceed ${totalMb} MiB.`
        : `图片总大小不能超过 ${totalMb} MiB。`,
    );
  }
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image file'));
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.readAsDataURL(file);
  });
}

/** Read and encode browser `File` objects into previewable composer image items. */
export async function readComposerImages(
  existing: readonly ComposerImageItem[],
  files: readonly File[],
  locale: PierLocale = 'zh',
): Promise<ComposerImageItem[]> {
  validateComposerImages(existing, files, locale);
  const encoded = await Promise.all(
    files.map(async (file) => {
      const dataUrl = await readFileAsDataUrl(file);
      const comma = dataUrl.indexOf(',');
      const data = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      const mediaType = file.type as ReplyImage['mediaType'];
      return {
        id: 'img-' + makeUuid(),
        name: file.name || 'image',
        size: file.size,
        mediaType,
        data,
        previewUrl: `data:${mediaType};base64,${data}`,
      } satisfies ComposerImageItem;
    }),
  );
  return encoded;
}

export function toReplyImages(items: readonly ComposerImageItem[]): ReplyImage[] {
  return items.map(({ mediaType, data }) => ({ mediaType, data }));
}

const ELEVATED_PERMISSION_IDS: ReadonlySet<string> = new Set([
  'full-access',
  'bypassPermissions',
  'turbo',
  'danger-full-access',
]);

/** Determine whether selecting a permission mode requires explicit user confirmation (never silently escalate). */
export function isElevatedPermissionMode(
  mode: PermissionMode | undefined,
  modeId?: string,
): boolean {
  if (mode?.requiresConfirmation) return true;
  const id = mode?.id ?? modeId;
  return !!id && ELEVATED_PERMISSION_IDS.has(id);
}

/** Check whether switching from `currentModeId` to `targetMode` requires an explicit confirmation guard. */
export function requiresPermissionConfirmation(
  targetMode: PermissionMode | undefined,
  currentEffectiveModeId: string | undefined,
): boolean {
  if (!targetMode) return false;
  if (!isElevatedPermissionMode(targetMode)) return false;
  return currentEffectiveModeId !== targetMode.id;
}

const effortLabelsZh: Record<string, string> = {
  none: '无',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
  ultra: '超高',
  persistent: '持续',
  auto: '自动',
};

const effortLabelsEn: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
  auto: 'Auto',
};

export function formatEffortLabel(effort: string, locale: PierLocale = 'zh'): string {
  const map = locale === 'en' ? effortLabelsEn : effortLabelsZh;
  return map[effort] ?? effort;
}

const serviceTierLabelsZh: Record<string, string> = {
  fast: 'Fast',
  ultrafast: '极速',
  flex: 'Flex',
  standard: '标准',
  priority: '优先',
  default: '标准',
};

const serviceTierLabelsEn: Record<string, string> = {
  fast: 'Fast',
  ultrafast: 'Ultra Fast',
  flex: 'Flex',
  standard: 'Standard',
  priority: 'Priority',
  default: 'Standard',
};

export function formatServiceTierLabel(
  tierId: string,
  tiers?: readonly ModelServiceTier[],
  locale: PierLocale = 'zh',
): string {
  const matched = tiers?.find((entry) => entry.id === tierId);
  if (matched?.name?.trim()) return matched.name.trim();
  const map = locale === 'en' ? serviceTierLabelsEn : serviceTierLabelsZh;
  return map[tierId.toLowerCase()] ?? tierId;
}

const permissionLabelsZh: Record<string, string> = {
  dontAsk: '自动拒绝',
  'read-only': '只读',
  acceptEdits: '自动接受编辑',
  'accept-edits': '自动接受编辑',
  auto: '自动模式',
  default: '默认（请求批准）',
  plan: '计划模式',
  bypassPermissions: '完全访问',
  'full-access': '完全访问',
  'ask-user': '请求批准',
  'auto-review': '帮我批准',
};

const permissionLabelsEn: Record<string, string> = {
  dontAsk: 'Auto Deny',
  'read-only': 'Read-only',
  acceptEdits: 'Auto-Accept Edits',
  'accept-edits': 'Auto-Accept Edits',
  auto: 'Auto Mode',
  default: 'Default (Ask)',
  plan: 'Plan Mode',
  bypassPermissions: 'Full Access',
  'full-access': 'Full Access',
  'ask-user': 'Ask Approval',
  'auto-review': 'Auto Review',
};

export function formatPermissionLabel(
  mode: PermissionMode | undefined,
  modeId: string | undefined,
  locale: PierLocale = 'zh',
): string {
  const id = mode?.id ?? modeId;
  if (!id) return locale === 'en' ? 'Default' : '默认权限';
  const map = locale === 'en' ? permissionLabelsEn : permissionLabelsZh;
  if (locale === 'en' && map[id]) return map[id];
  return mode?.label || map[id] || id;
}

/** Assemble clean ReplySettings omitting empty fields so default inheritance stays intact. */
export function compactReplySettings(settings?: ReplySettings): ReplySettings | undefined {
  if (!settings) return undefined;
  const next: ReplySettings = {};
  if (settings.provider?.trim()) next.provider = settings.provider.trim();
  if (settings.model?.trim()) next.model = settings.model.trim();
  if (settings.effort?.trim()) next.effort = settings.effort.trim();
  if (settings.serviceTier?.trim()) next.serviceTier = settings.serviceTier.trim();
  if (settings.permissionMode?.trim()) next.permissionMode = settings.permissionMode.trim();
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Return only staged settings that differ from the session's currently applied selection. */
export function effectiveReplySettings(
  staged?: ReplySettings,
  applied?: ReplySettings,
): ReplySettings | undefined {
  const compact = compactReplySettings(staged);
  if (!compact) return undefined;
  const current = compactReplySettings(applied);
  const remaining: ReplySettings = { ...compact };
  const sameModel = !remaining.model || current?.model === remaining.model;
  if (remaining.model && current?.model === remaining.model) delete remaining.model;
  if (sameModel) {
    if (remaining.effort && current?.effort === remaining.effort) delete remaining.effort;
    if (remaining.serviceTier && current?.serviceTier === remaining.serviceTier) {
      delete remaining.serviceTier;
    }
  }
  if (remaining.permissionMode && current?.permissionMode === remaining.permissionMode) {
    delete remaining.permissionMode;
  }
  return compactReplySettings(remaining);
}

/** Strip fields from `staged` already delivered in `delivered`, preserving newer edits and steers. */
export function stripDeliveredReplySettings(
  staged?: ReplySettings,
  delivered?: ReplySettings,
): ReplySettings | undefined {
  const compactStaged = compactReplySettings(staged);
  if (!compactStaged) return undefined;
  const compactDelivered = compactReplySettings(delivered);
  if (!compactDelivered) return compactStaged;
  const remaining: ReplySettings = { ...compactStaged };
  if (remaining.model && remaining.model === compactDelivered.model) delete remaining.model;
  if (remaining.effort && remaining.effort === compactDelivered.effort) delete remaining.effort;
  if (remaining.serviceTier && remaining.serviceTier === compactDelivered.serviceTier) {
    delete remaining.serviceTier;
  }
  if (remaining.permissionMode && remaining.permissionMode === compactDelivered.permissionMode) {
    delete remaining.permissionMode;
  }
  return compactReplySettings(remaining);
}

/**
 * True when an outbound embed message will attach to the currently running turn
 * (native steer/queue or implicit running send) rather than starting a fresh turn.
 * Daemon-side queue entries (`mode: 'queue'` without a native `turnId`) start a
 * fresh turn once idle, so staged settings may travel with them.
 */
export function isEmbedActiveTurnInput(input: {
  activeDelivery?: TurnDelivery;
  isRunning?: boolean;
}): boolean {
  if (input.activeDelivery) {
    return !(input.activeDelivery.mode === 'queue' && !input.activeDelivery.turnId);
  }
  return Boolean(input.isRunning);
}

/** Resolve the effective in-flight turn delivery target from runtime capabilities and user preference. */
export function resolveTurnDelivery(
  capabilities: {
    steerableTurnId?: string;
    queueableTurnId?: string;
    queueable?: boolean;
    access?: { mode?: string; reasonCode?: string };
    session?: { activity?: { state?: string } };
  },
  preferredMode: TurnDelivery['mode'] = 'steer',
): TurnDelivery | undefined {
  const { steerableTurnId, queueableTurnId, queueable, access } = capabilities;
  const state = capabilities.session?.activity?.state;
  const busy = state === 'running' || state === 'waiting-approval' || state === 'waiting-input';
  const occupied = access?.mode === 'read-only' && access?.reasonCode === 'session_in_use';
  const hasDaemonQueue = Boolean(queueable && (busy || occupied));
  if (steerableTurnId && (queueableTurnId || hasDaemonQueue)) {
    if (preferredMode === 'queue') {
      return queueableTurnId ? { mode: 'queue', turnId: queueableTurnId } : { mode: 'queue' };
    }
    return { mode: 'steer', turnId: steerableTurnId };
  }
  if (steerableTurnId) return { mode: 'steer', turnId: steerableTurnId };
  if (queueableTurnId) return { mode: 'queue', turnId: queueableTurnId };
  if (hasDaemonQueue) return { mode: 'queue' };
  return undefined;
}

export interface QuestionDraft {
  selected: string[];
  text: string;
}

/** Determine whether the current question step can advance or submit. */
export function isQuestionStepReady(
  questions: readonly Question[],
  drafts: readonly QuestionDraft[],
  index: number,
): boolean {
  const question = questions[index];
  const draft = drafts[index];
  if (!question || !draft) return false;
  const last = index === questions.length - 1;
  const hasCurrent = draft.selected.length > 0 || draft.text.trim().length > 0;
  if (question.required === false) {
    if (!last) return true;
    return drafts.some((item) => item.selected.length > 0 || item.text.trim().length > 0);
  }
  return hasCurrent;
}

/** Build a protocol-valid answer map matching `@ai-pier/core` `validateQuestionResponse`. */
export function buildQuestionAnswers(
  questions: readonly Question[],
  drafts: readonly QuestionDraft[],
): Record<string, string[]> {
  const answers: Record<string, string[]> = Object.create(null);
  questions.forEach((question, i) => {
    const draft = drafts[i];
    if (!draft) return;
    if (draft.selected.length > 0) {
      answers[question.id] = [...draft.selected];
    }
    const trimmed = draft.text.trim();
    if (trimmed) {
      const targetId = question.customId ?? question.id;
      const existing = answers[targetId] ?? [];
      if (!existing.includes(trimmed)) {
        answers[targetId] = [...existing, trimmed];
      }
    }
  });
  return answers;
}
