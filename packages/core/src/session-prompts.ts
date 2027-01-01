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
/** Shared scan ceiling for both `/prompts` indexing and `aroundTurn` lookup so reachability matches 1:1. */
const MAX_HISTORY_SCAN_PAGES = 50;
const MAX_ANCHOR_INDEX_SESSIONS = 64;
export const AROUND_TURN_MAX_LENGTH = 256;

/**
 * Bounded per-service index mapping prompt message/turn IDs to the coarse `before` cursor
 * discovered during `/prompts` scans (`null` = head page, `string` = older page cursor).
 */
export class PromptPageAnchorIndex {
  private readonly bySession = new Map<string, Map<string, string | null>>();

  replace(sessionId: string, anchors: ReadonlyMap<string, string | null>): void {
    this.bySession.delete(sessionId);
    if (anchors.size === 0) return;
    if (this.bySession.size >= MAX_ANCHOR_INDEX_SESSIONS) {
      const oldest = this.bySession.keys().next().value;
      if (oldest !== undefined) this.bySession.delete(oldest);
    }
    this.bySession.set(sessionId, new Map(anchors));
  }

  lookup(sessionId: string, target: string): string | null | undefined {
    const entry = this.bySession.get(sessionId);
    if (!entry) return undefined;
    // Refresh LRU order.
    this.bySession.delete(sessionId);
    this.bySession.set(sessionId, entry);
    return entry.get(target);
  }

  clearTarget(sessionId: string, target: string): void {
    this.bySession.get(sessionId)?.delete(target);
  }
}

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
  anchorIndex?: PromptPageAnchorIndex;
}): Promise<SessionPromptsResponse> {
  const { sessionId, nativeId, adapter, assertVisible, projectMessages, runScoped, anchorIndex } =
    params;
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
  const pageAnchors = new Map<string, string | null>();
  const recordPageAnchors = (items: readonly ExtractedPromptCandidate[], cursor: string | null) => {
    for (const item of items) {
      if (!pageAnchors.has(item.id)) pageAnchors.set(item.id, cursor);
      if (item.turnId && !pageAnchors.has(item.turnId)) pageAnchors.set(item.turnId, cursor);
    }
  };
  const headCandidates = extractPromptCandidates(await projectMessages(head.messages));
  recordPageAnchors(headCandidates, null);
  const pagesNewestToOldest: ExtractedPromptCandidate[][] = [headCandidates];

  let before = head.history?.before;
  let scannedPages = 0;
  let truncated = false;
  const seenCursors = new Set<string>();

  while (before && adapter.readHistory) {
    if (scannedPages >= MAX_HISTORY_SCAN_PAGES) {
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
    const pageCandidates = extractPromptCandidates(await projectMessages(older.messages));
    recordPageAnchors(pageCandidates, cursor);
    pagesNewestToOldest.push(pageCandidates);
    const nextBefore = older.history?.before;
    if (!nextBefore || nextBefore === cursor) {
      before = undefined;
      break;
    }
    before = nextBefore;
  }

  anchorIndex?.replace(sessionId, pageAnchors);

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
  anchorIndex?: PromptPageAnchorIndex;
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
    anchorIndex,
  } = params;

  const requestedTurns = Math.min(historyLimits.maxTurns, Math.max(1, turns));
  const scanTurns = historyLimits.maxTurns;
  const maxFineHops = Math.ceil(scanTurns / requestedTurns) + 2;

  const narrowFromCursor = async (startCursor: string): Promise<HistoryPage | undefined> => {
    if (!adapter.readHistory) return undefined;
    let fineCursor: string | undefined = startCursor;
    const seenFine = new Set<string>();
    for (let hop = 0; hop < maxFineHops && fineCursor; hop += 1) {
      if (seenFine.has(fineCursor)) break;
      seenFine.add(fineCursor);
      const cursor: string = fineCursor;
      const page: NativeHistoryPage = await runScoped(() =>
        adapter.readHistory!(nativeId, {
          before: cursor,
          turns: requestedTurns,
          ...(toolBodies && { toolBodies }),
        }),
      );
      assertVisible(page.source);
      const projectedMessages = await projectMessages(page.messages);
      const candidatePage: TranscriptPage = {
        ...(page.latestPlan && { latestPlan: page.latestPlan }),
        messages: projectedMessages,
        ...(page.turns && { turns: page.turns }),
        history: {
          ...(page.history?.before && { before: page.history.before }),
          after: 'latest',
        },
      };
      if (pageContainsTurn(candidatePage, aroundTurn)) {
        return { ...candidatePage, sessionId };
      }
      const nextBefore: string | undefined = page.history?.before;
      if (!nextBefore || nextBefore === cursor) break;
      fineCursor = nextBefore;
    }
    return undefined;
  };

  // Fast path: reuse the coarse page cursor already discovered during `/prompts` indexing
  // so clicking early turns in 500+ turn sessions avoids re-walking history from head.
  const anchorCursor = anchorIndex?.lookup(sessionId, aroundTurn);
  if (typeof anchorCursor === 'string' && adapter.readHistory) {
    try {
      const hit = await narrowFromCursor(anchorCursor);
      if (hit) return hit;
      anchorIndex?.clearTarget(sessionId, aroundTurn);
    } catch (error) {
      if (error instanceof PierError && (error.status === 400 || error.status === 404)) {
        anchorIndex?.clearTarget(sessionId, aroundTurn);
      } else {
        throw error;
      }
    }
  }

  const head = await runScoped(() =>
    adapter.read(nativeId, {
      recentTurns: requestedTurns,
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

  // Coarse scan uses `historyLimits.maxTurns` (decoupled from output window `requestedTurns`)
  // and +1 page budget so `requestedTurns + (MAX_HISTORY_SCAN_PAGES + 1) * maxTurns`
  // strictly covers every turn reachable by `collectSessionPromptsFromAdapter`.
  const coarseBudget =
    requestedTurns < scanTurns ? MAX_HISTORY_SCAN_PAGES + 1 : MAX_HISTORY_SCAN_PAGES;
  let before: string | undefined = head.history.before;
  const seenCursors = new Set<string>();
  let scanned = 0;

  while (before && scanned < coarseBudget) {
    if (seenCursors.has(before)) break;
    seenCursors.add(before);
    scanned += 1;
    const cursor: string = before;
    const older: NativeHistoryPage = await runScoped(() =>
      adapter.readHistory!(nativeId, {
        before: cursor,
        turns: scanTurns,
        toolBodies: requestedTurns >= scanTurns ? (toolBodies ?? 'on-demand') : 'on-demand',
      }),
    );
    assertVisible(older.source);
    if (pageContainsTurn(older, aroundTurn)) {
      if (requestedTurns >= scanTurns) {
        const projectedMessages = await projectMessages(older.messages);
        return {
          ...(older.latestPlan && { latestPlan: older.latestPlan }),
          messages: projectedMessages,
          ...(older.turns && { turns: older.turns }),
          history: {
            ...(older.history?.before && { before: older.history.before }),
            after: 'latest',
          },
          sessionId,
        };
      }
      const narrowed = await narrowFromCursor(cursor);
      if (narrowed) return narrowed;
    }
    const nextBefore: string | undefined = older.history?.before;
    if (!nextBefore || nextBefore === cursor) break;
    before = nextBefore;
  }

  throw new PierError('turn_not_found', '未找到目标提问所在的对话轮次。', 404);
}
