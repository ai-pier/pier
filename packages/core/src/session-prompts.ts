import type {
  Adapter,
  HistoryPage,
  NativeHistoryPage,
  TranscriptPage,
  TranscriptReadOptions,
} from './adapter.ts';
import type { Message } from './index.ts';
import { historyLimits } from './adapter.ts';
import { PierError } from './error.ts';
import { parsePromptEnvelopes } from './mentions.ts';
import { parseSystemEnvelopes } from './system-envelope.ts';
import { selectExchanges } from './timeline.ts';

export interface SessionPromptEntry {
  /** First user message ID in the exchange (scroll target `[data-message-id]`). */
  id: string;
  /** Native turn ID associated with this prompt exchange, when available. */
  turnId?: string;
  /** 1-based monotonic sequence across the entire session (oldest = 1). */
  seq: number;
  /** ISO-8601 timestamp when the prompt was sent. */
  at?: string;
  /** Clean single-line preview (max 140 chars), stripped of system/peer/mention envelopes. */
  preview: string;
  /** Number of user attachment items (e.g. images) attached to this prompt exchange. */
  imageCount: number;
  /** True when the prompt was synthetically injected (system envelope, cron, or peer routing). */
  isSynthetic: boolean;
}

export interface SessionPromptsResponse {
  sessionId: string;
  total: number;
  humanCount: number;
  syntheticCount: number;
  prompts: SessionPromptEntry[];
  /** True when the history scan hit the safety page ceiling before reaching session start. */
  truncated?: boolean;
}

const MAX_PREVIEW_CHARS = 140;
const MAX_PROMPT_SCAN_PAGES = 50;
const MAX_AROUND_TURN_SCAN_PAGES = 50;
export const AROUND_TURN_MAX_LENGTH = 256;

function clipPreview(raw: string): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length <= MAX_PREVIEW_CHARS) return normalized;
  return (
    normalized
      .slice(0, Math.max(1, MAX_PREVIEW_CHARS - 1))
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd() + '…'
  );
}

export interface ExtractedPromptCandidate {
  id: string;
  turnId?: string;
  at?: string;
  preview: string;
  imageCount: number;
  isSynthetic: boolean;
}

/**
 * Pure, single-source prompt extractor aligned with `selectExchanges`.
 * Classifies synthetic system/cron/peer prompts using `@ai-pier/core` envelope parsers
 * and never retains tool bodies or long Markdown payloads.
 */
export function extractPromptCandidates(messages: readonly Message[]): ExtractedPromptCandidate[] {
  const out: ExtractedPromptCandidate[] = [];
  for (const { prompt } of selectExchanges(messages)) {
    if (!prompt.length) continue;
    const first = prompt[0]!;
    const imageCount = prompt.filter((m) => m.presentation?.kind === 'attachment').length;
    const rawText = prompt
      .filter((m) => !m.presentation)
      .map((m) => m.text)
      .join('\n')
      .trim();

    let isSynthetic = false;
    let preview = '';

    if (rawText) {
      const sys = parseSystemEnvelopes(rawText);
      if (sys.hasSystemEnvelope) {
        const firstEnv = sys.envelopes[0]!;
        const allAutomatedWakeup = sys.envelopes.every(
          (env) => env.kind === 'cron' || env.kind === 'wakeup',
        );
        if (sys.isStandalone && imageCount === 0) {
          isSynthetic = true;
          const label =
            firstEnv.summary && firstEnv.summary !== firstEnv.title
              ? `${firstEnv.title} · ${firstEnv.summary}`
              : firstEnv.title;
          preview = clipPreview(label || firstEnv.tagName);
        } else {
          const parsed = parsePromptEnvelopes(sys.humanBody);
          if (parsed.peer || allAutomatedWakeup) {
            isSynthetic = true;
            const fallback =
              parsed.text.trim() ||
              parsed.peer?.fromTitle ||
              firstEnv.summary ||
              firstEnv.title ||
              firstEnv.tagName;
            preview = clipPreview(fallback);
          } else {
            preview = clipPreview(parsed.text || firstEnv.title);
          }
        }
      } else {
        const parsed = parsePromptEnvelopes(rawText);
        if (parsed.peer) {
          isSynthetic = true;
          const fallback = parsed.text.trim() || parsed.peer.fromTitle || '跨会话消息';
          preview = clipPreview(fallback);
        } else {
          preview = clipPreview(parsed.text);
        }
      }
    }

    if (!preview && imageCount > 0) {
      preview = imageCount > 1 ? `附件 (${imageCount})` : '附件';
    }
    if (!preview) preview = '附件';

    out.push({
      id: first.id,
      ...(first.turnId !== undefined && { turnId: first.turnId }),
      ...(first.at !== undefined && { at: first.at }),
      preview,
      imageCount,
      isSynthetic,
    });
  }
  return out;
}

export function buildSessionPromptsResponse(
  sessionId: string,
  candidates: readonly ExtractedPromptCandidate[],
  truncated = false,
): SessionPromptsResponse {
  let humanCount = 0;
  let syntheticCount = 0;
  const prompts: SessionPromptEntry[] = candidates.map((item, idx) => {
    if (item.isSynthetic) syntheticCount += 1;
    else humanCount += 1;
    return {
      id: item.id,
      ...(item.turnId !== undefined && { turnId: item.turnId }),
      seq: idx + 1,
      ...(item.at !== undefined && { at: item.at }),
      preview: item.preview,
      imageCount: item.imageCount,
      isSynthetic: item.isSynthetic,
    };
  });
  return {
    sessionId,
    total: prompts.length,
    humanCount,
    syntheticCount,
    prompts,
    ...(truncated && { truncated: true }),
  };
}

/**
 * Convenience helper to derive a full `SessionPromptsResponse` from an already-loaded message array
 * (used for client-side fallback when offline or in static demo sources).
 */
export function extractSessionPrompts(
  sessionId: string,
  messages: readonly Message[],
): SessionPromptsResponse {
  return buildSessionPromptsResponse(sessionId, extractPromptCandidates(messages));
}

function pageContainsTurn(page: TranscriptPage, aroundTurn: string): boolean {
  if (page.turns?.some((t) => t.id === aroundTurn)) return true;
  return page.messages.some((m) => m.turnId === aroundTurn || m.id === aroundTurn);
}

export async function collectSessionPromptsFromAdapter(params: {
  sessionId: string;
  nativeId: string;
  adapter: Adapter;
  assertVisible: (source: { nativeId: string; cwd: string }) => void;
  projectMessages: (messages: readonly Message[]) => Promise<Message[]>;
  runScoped: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<SessionPromptsResponse> {
  const { sessionId, nativeId, adapter, assertVisible, projectMessages, runScoped } = params;
  if (adapter.readPrompts) {
    const native = await runScoped(() => adapter.readPrompts!(nativeId));
    assertVisible(native.source);
    let humanCount = 0;
    let syntheticCount = 0;
    const prompts = native.prompts.map((entry, idx) => {
      if (entry.isSynthetic) syntheticCount += 1;
      else humanCount += 1;
      return { ...entry, seq: idx + 1 };
    });
    return {
      sessionId,
      total: prompts.length,
      humanCount,
      syntheticCount,
      prompts,
      ...(native.truncated && { truncated: true }),
    };
  }
  const head = await runScoped(() =>
    adapter.read(nativeId, {
      recentTurns: historyLimits.maxTurns,
      toolBodies: 'on-demand',
      proseOnly: true,
    }),
  );
  assertVisible(head.session);

  // Extract lightweight prompt metadata per page so full tool bodies and assistant markdown
  // are discarded immediately as we walk backward through history.
  const pagesNewestToOldest: ExtractedPromptCandidate[][] = [
    extractPromptCandidates(await projectMessages(head.messages)),
  ];

  let before = head.history?.before;
  let scannedPages = 0;
  let truncated = false;
  const seenCursors = new Set<string>();

  while (before && adapter.readHistory) {
    if (scannedPages >= MAX_PROMPT_SCAN_PAGES) {
      truncated = true;
      break;
    }
    if (seenCursors.has(before)) break;
    seenCursors.add(before);
    scannedPages += 1;
    const cursor = before;
    const older: NativeHistoryPage = await runScoped(() =>
      adapter.readHistory!(nativeId, {
        before: cursor,
        turns: historyLimits.maxTurns,
        toolBodies: 'on-demand',
      }),
    );
    assertVisible(older.source);
    pagesNewestToOldest.push(extractPromptCandidates(await projectMessages(older.messages)));
    const nextBefore = older.history?.before;
    if (!nextBefore || nextBefore === cursor) {
      before = undefined;
      break;
    }
    before = nextBefore;
  }

  const ordered: ExtractedPromptCandidate[] = [];
  const seenPromptIds = new Set<string>();
  for (let i = pagesNewestToOldest.length - 1; i >= 0; i -= 1) {
    for (const item of pagesNewestToOldest[i]!) {
      if (seenPromptIds.has(item.id)) continue;
      seenPromptIds.add(item.id);
      ordered.push(item);
    }
  }
  return buildSessionPromptsResponse(sessionId, ordered, truncated);
}

export async function readSessionHistoryAroundTurn(params: {
  sessionId: string;
  nativeId: string;
  adapter: Adapter;
  aroundTurn: string;
  turns: number;
  toolBodies?: TranscriptReadOptions['toolBodies'];
  assertVisible: (source: { nativeId: string; cwd: string }) => void;
  projectMessages: (messages: readonly Message[]) => Promise<Message[]>;
  runScoped: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<HistoryPage> {
  const {
    sessionId,
    nativeId,
    adapter,
    aroundTurn,
    turns,
    toolBodies,
    assertVisible,
    projectMessages,
    runScoped,
  } = params;

  const pageSize = Math.min(historyLimits.maxTurns, Math.max(1, turns));
  const head = await runScoped(() =>
    adapter.read(nativeId, {
      recentTurns: pageSize,
      ...(toolBodies && { toolBodies }),
    }),
  );
  assertVisible(head.session);

  const projectedHead = await projectMessages(head.messages);
  const headPage: TranscriptPage = {
    ...(head.latestPlan && { latestPlan: head.latestPlan }),
    messages: projectedHead,
    ...(head.turns && { turns: head.turns }),
    ...(head.history && { history: head.history }),
  };
  if (pageContainsTurn(headPage, aroundTurn)) {
    return { ...headPage, sessionId };
  }

  if (!adapter.readHistory || !head.history?.before) {
    throw new PierError('turn_not_found', '未找到目标提问所在的对话轮次。', 404);
  }

  let before: string | undefined = head.history.before;
  const seenCursors = new Set<string>();
  let scanned = 0;

  while (before && scanned < MAX_AROUND_TURN_SCAN_PAGES) {
    if (seenCursors.has(before)) break;
    seenCursors.add(before);
    scanned += 1;
    const cursor: string = before;
    const older: NativeHistoryPage = await runScoped(() =>
      adapter.readHistory!(nativeId, {
        before: cursor,
        turns: pageSize,
        ...(toolBodies && { toolBodies }),
      }),
    );
    assertVisible(older.source);
    const projectedMessages = await projectMessages(older.messages);
    const candidatePage: TranscriptPage = {
      ...(older.latestPlan && { latestPlan: older.latestPlan }),
      messages: projectedMessages,
      ...(older.turns && { turns: older.turns }),
      history: {
        ...(older.history?.before && { before: older.history.before }),
        after: 'latest',
      },
    };
    if (pageContainsTurn(candidatePage, aroundTurn)) {
      return { ...candidatePage, sessionId };
    }
    const nextBefore: string | undefined = older.history?.before;
    if (!nextBefore || nextBefore === cursor) break;
    before = nextBefore;
  }

  throw new PierError('turn_not_found', '未找到目标提问所在的对话轮次。', 404);
}
