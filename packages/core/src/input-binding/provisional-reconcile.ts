import type { Message } from '../index.ts';
import { parsePromptEnvelopes } from '../mentions.ts';

const PROVISIONAL_BEFORE_COMMIT_MS = 2_000;
const PROVISIONAL_AFTER_COMMIT_MS = 120_000;
const PROVISIONAL_ORDER_DRIFT_MS = 2_000;
const UUID_IDENTITY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LEADING_STRUCTURED_ENVELOPE =
  /^\s*<pier-([a-z0-9-]+)(?:\s[^>]*)?>\r?\n([\s\S]*?)\r?\n<\/pier-\1>\s*/i;
const TRAILING_STRUCTURED_ENVELOPE =
  /\r?\n*<pier-([a-z0-9-]+)(?:\s[^>]*)?>\r?\n([\s\S]*?)\r?\n<\/pier-\1>\s*$/i;

interface ParsedTime {
  readonly ms: number;
  readonly wholeSecond: boolean;
}

interface GroupAttachments {
  readonly count: number;
  readonly keys: ReadonlySet<string>;
  readonly names: ReadonlySet<string>;
  readonly mediaTypes: readonly string[];
}

interface CommittedUserGroup {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly turnId?: string;
  readonly normalizedText: string;
  readonly strippedNormalizedText: string;
  readonly attachments: GroupAttachments;
  readonly operationIds: ReadonlySet<string>;
  readonly sourceIds: ReadonlySet<string>;
  readonly at?: ParsedTime;
  readonly hasCommittedReply: boolean;
  readonly latestReplyAt?: ParsedTime;
}

interface ProvisionalUserGroup {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly turnId?: string;
  readonly normalizedText: string;
  readonly strippedNormalizedText: string;
  readonly attachments: GroupAttachments;
  readonly operationIds: ReadonlySet<string>;
  readonly sourceIds: ReadonlySet<string>;
  readonly at?: ParsedTime;
}

function isUserInputMessage(message: Message): boolean {
  return (
    message.role === 'user' && (!message.presentation || message.presentation.kind === 'attachment')
  );
}

function isUserAttachment(message: Message): boolean {
  return message.presentation?.kind === 'attachment' || message.nativeType === 'userImage';
}

function parseTimestamp(at?: string): ParsedTime | undefined {
  if (!at) return undefined;
  const ms = Date.parse(at);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return { ms, wholeSecond: ms % 1000 === 0 };
}

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

function stripPromptEnvelopes(raw: string): string {
  let body = raw.replace(/\r\n?/g, '\n');
  for (let pass = 0; pass < 8; pass += 1) {
    if (!body.includes('<pier-')) break;
    const before = body;
    const parsed = parsePromptEnvelopes(body);
    if (parsed.text !== body) body = parsed.text;
    const leading = LEADING_STRUCTURED_ENVELOPE.exec(body);
    if (leading) body = body.slice(leading[0].length).trimStart();
    const trailing = TRAILING_STRUCTURED_ENVELOPE.exec(body);
    if (trailing) body = body.slice(0, trailing.index).trimEnd();
    if (body === before) break;
  }
  return body;
}

function attachmentBasename(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const parts = trimmed.split(/[/\\]/).filter(Boolean);
  return parts.at(-1) ?? '';
}

function summarizeGroupSlice(
  messages: readonly Message[],
  startIdx: number,
  endIdx: number,
): {
  normalizedText: string;
  strippedNormalizedText: string;
  attachments: GroupAttachments;
  operationIds: Set<string>;
  sourceIds: Set<string>;
  at?: ParsedTime;
} {
  let normalizedText = '';
  let strippedNormalizedText = '';
  let foundText = false;
  let count = 0;
  const keys = new Set<string>();
  const names = new Set<string>();
  const mediaTypes: string[] = [];
  const operationIds = new Set<string>();
  const sourceIds = new Set<string>();
  let at: ParsedTime | undefined;

  for (let i = startIdx; i < endIdx; i += 1) {
    const msg = messages[i]!;
    if (!at) at = parseTimestamp(msg.at);
    if (msg.operationId) operationIds.add(msg.operationId);
    if (msg.sourceMessageId) sourceIds.add(msg.sourceMessageId);
    if (isUserAttachment(msg)) {
      count += 1;
      const key =
        msg.presentation?.kind === 'attachment'
          ? (msg.presentation.assetId ?? msg.presentation.imageKey)
          : undefined;
      if (key) keys.add(key);
      const rawName =
        msg.presentation?.kind === 'attachment' && msg.presentation.name
          ? msg.presentation.name
          : msg.text;
      const base = attachmentBasename(rawName);
      if (base) names.add(base);
      const mediaType =
        msg.presentation?.kind === 'attachment' && msg.presentation.mediaType
          ? msg.presentation.mediaType.trim().toLowerCase()
          : '';
      if (mediaType) mediaTypes.push(mediaType);
      continue;
    }
    if (!foundText) {
      foundText = true;
      normalizedText = normalizeText(msg.text);
      strippedNormalizedText = normalizeText(stripPromptEnvelopes(msg.text));
    }
  }

  mediaTypes.sort();
  return {
    normalizedText,
    strippedNormalizedText,
    attachments: { count, keys, names, mediaTypes },
    operationIds,
    sourceIds,
    at,
  };
}

function inspectCommittedReply(
  messages: readonly Message[],
  groupEndIdx: number,
  turnId: string | undefined,
): { hasCommittedReply: boolean; latestReplyAt?: ParsedTime } {
  // Phase 1: Cross contiguous committed user-only turns drained in a single batch
  // (e.g. multiple queued USER_INPUT turns sharing the trailing turn's reply).
  let scanStart = groupEndIdx;
  let batchTurnId = turnId;
  while (scanStart < messages.length) {
    const candidate = messages[scanStart]!;
    if (candidate.provisional) {
      scanStart += 1;
      continue;
    }
    if (isUserInputMessage(candidate)) {
      if (candidate.turnId !== undefined) batchTurnId = candidate.turnId;
      scanStart += 1;
      continue;
    }
    break;
  }

  // Phase 2: Inspect committed assistant replies strictly inside the batch's trailing turn.
  let hasCommittedReply = false;
  let latestReplyAt: ParsedTime | undefined;

  for (let i = scanStart; i < messages.length; i += 1) {
    const next = messages[i]!;
    if (next.provisional) continue;
    if (batchTurnId !== undefined) {
      if (next.turnId !== undefined && next.turnId !== batchTurnId) break;
    } else if (next.role === 'user' && !isUserAttachment(next)) {
      break;
    }
    if (next.role !== 'assistant') continue;
    if (next.presentation?.kind === 'reasoning') continue;
    if (next.text.trim().length > 0 || next.presentation !== undefined) {
      hasCommittedReply = true;
      const parsed = parseTimestamp(next.at);
      if (parsed && (!latestReplyAt || parsed.ms >= latestReplyAt.ms)) {
        latestReplyAt = parsed;
      }
    }
  }

  return { hasCommittedReply, latestReplyAt };
}

function sameUserGroupBoundary(first: Message, next: Message): boolean {
  if (next.turnId !== first.turnId) return false;
  if (Boolean(next.provisional) !== Boolean(first.provisional)) return false;
  if (!isUserInputMessage(next)) return false;
  if (first.operationId || next.operationId) {
    return first.operationId === next.operationId;
  }
  if (first.sourceMessageId || next.sourceMessageId) {
    return first.sourceMessageId === next.sourceMessageId;
  }
  return !isUserAttachment(first) && isUserAttachment(next);
}

function collectUserGroups(messages: readonly Message[]): {
  committed: CommittedUserGroup[];
  provisional: ProvisionalUserGroup[];
} {
  const committed: CommittedUserGroup[] = [];
  const provisional: ProvisionalUserGroup[] = [];
  let i = 0;

  while (i < messages.length) {
    const first = messages[i]!;
    if (!isUserInputMessage(first)) {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < messages.length && sameUserGroupBoundary(first, messages[end]!)) {
      end += 1;
    }
    const summary = summarizeGroupSlice(messages, i, end);
    if (first.provisional) {
      provisional.push({
        startIdx: i,
        endIdx: end,
        turnId: first.turnId,
        ...summary,
      });
    } else {
      const reply = inspectCommittedReply(messages, end, first.turnId);
      committed.push({
        startIdx: i,
        endIdx: end,
        turnId: first.turnId,
        ...summary,
        ...reply,
      });
    }
    i = end;
  }

  return { committed, provisional };
}

function attachmentsMatch(
  committed: GroupAttachments,
  provisional: GroupAttachments,
  hasNonEmptyText: boolean,
): boolean {
  if (committed.count !== provisional.count) return false;
  if (provisional.count === 0) return true;
  if (provisional.keys.size === provisional.count) {
    let allKeys = true;
    for (const key of provisional.keys) {
      if (!committed.keys.has(key)) {
        allKeys = false;
        break;
      }
    }
    if (allKeys) return true;
  }
  if (provisional.names.size === provisional.count) {
    let allNames = true;
    for (const name of provisional.names) {
      if (!committed.names.has(name)) {
        allNames = false;
        break;
      }
    }
    if (allNames) return true;
  }
  // When a text+image upload is persisted under a generated native filename (and an adapter
  // uses a different provisional key), non-empty text match + materialized native image count
  // + matching mediaType multiset safely confirms the landed attachments.
  if (hasNonEmptyText && committed.keys.size === committed.count) {
    if (
      provisional.mediaTypes.length === provisional.count &&
      committed.mediaTypes.length === committed.count
    ) {
      return provisional.mediaTypes.every((type, idx) => committed.mediaTypes[idx] === type);
    }
    return provisional.mediaTypes.length === 0 || committed.mediaTypes.length === 0;
  }
  return false;
}

function textMatches(committed: CommittedUserGroup, provisional: ProvisionalUserGroup): boolean {
  if (provisional.normalizedText.length === 0) {
    return committed.normalizedText.length === 0;
  }
  if (committed.normalizedText === provisional.normalizedText) return true;
  return (
    provisional.strippedNormalizedText.length > 0 &&
    committed.strippedNormalizedText === provisional.strippedNormalizedText
  );
}

function hasIdentityConflict(
  committed: CommittedUserGroup,
  provisional: ProvisionalUserGroup,
  allProvisionalSourceOwners: ReadonlyMap<string, ProvisionalUserGroup>,
): boolean {
  for (const opId of committed.operationIds) {
    if (!provisional.operationIds.has(opId) && !provisional.sourceIds.has(opId)) {
      return true;
    }
  }
  for (const srcId of committed.sourceIds) {
    const owner = allProvisionalSourceOwners.get(srcId);
    if (owner && owner !== provisional) return true;
    if (
      UUID_IDENTITY_PATTERN.test(srcId) &&
      !provisional.sourceIds.has(srcId) &&
      !provisional.operationIds.has(srcId)
    ) {
      return true;
    }
  }
  return false;
}

interface TurnBlock {
  readonly turnId?: string;
  readonly messages: Message[];
  readonly standaloneProvisionalUser: boolean;
  readonly provisionalAtMs?: number;
  readonly committedStartMs?: number;
}

function reorderOutOfOrderProvisionalUserTurns(messages: Message[]): Message[] {
  const turnNonProvisionalCount = new Map<string, number>();
  const turnBlockCount = new Map<string, number>();

  for (const msg of messages) {
    if (!msg.turnId) continue;
    if (!msg.provisional || !isUserInputMessage(msg)) {
      turnNonProvisionalCount.set(msg.turnId, (turnNonProvisionalCount.get(msg.turnId) ?? 0) + 1);
    }
  }

  const rawBlocks: Array<{ turnId?: string; messages: Message[] }> = [];
  for (const msg of messages) {
    const prev = rawBlocks.at(-1);
    if (prev && msg.turnId !== undefined && prev.turnId === msg.turnId) {
      prev.messages.push(msg);
    } else {
      rawBlocks.push({ turnId: msg.turnId, messages: [msg] });
      if (msg.turnId !== undefined) {
        turnBlockCount.set(msg.turnId, (turnBlockCount.get(msg.turnId) ?? 0) + 1);
      }
    }
  }

  const blocks: TurnBlock[] = rawBlocks.map((block) => {
    const standalone =
      block.turnId !== undefined &&
      (turnNonProvisionalCount.get(block.turnId) ?? 0) === 0 &&
      (turnBlockCount.get(block.turnId) ?? 0) === 1;
    let provisionalAtMs: number | undefined;
    let committedStartMs: number | undefined;
    for (const msg of block.messages) {
      const parsed = parseTimestamp(msg.at);
      if (!parsed) continue;
      if (msg.provisional) {
        if (provisionalAtMs === undefined || parsed.ms < provisionalAtMs) {
          provisionalAtMs = parsed.ms;
        }
      } else if (committedStartMs === undefined || parsed.ms < committedStartMs) {
        committedStartMs = parsed.ms;
      }
    }
    return {
      turnId: block.turnId,
      messages: block.messages,
      standaloneProvisionalUser: standalone && provisionalAtMs !== undefined,
      provisionalAtMs,
      committedStartMs,
    };
  });

  // Identify standalone provisional user blocks that trail behind a strictly newer committed turn.
  const movedIndices = new Set<number>();
  let maxCommittedStartMs = -Infinity;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.committedStartMs !== undefined && block.committedStartMs > maxCommittedStartMs) {
      maxCommittedStartMs = block.committedStartMs;
    }
    if (
      block.standaloneProvisionalUser &&
      block.provisionalAtMs !== undefined &&
      maxCommittedStartMs > block.provisionalAtMs + PROVISIONAL_ORDER_DRIFT_MS
    ) {
      movedIndices.add(i);
    }
  }

  if (movedIndices.size === 0) return messages;

  const baseBlocks: TurnBlock[] = [];
  const movedBlocks: TurnBlock[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    if (movedIndices.has(i)) movedBlocks.push(blocks[i]!);
    else baseBlocks.push(blocks[i]!);
  }

  for (const moved of movedBlocks) {
    const targetMs = moved.provisionalAtMs!;
    const insertIdx = baseBlocks.findIndex(
      (candidate) =>
        candidate.committedStartMs !== undefined &&
        candidate.committedStartMs > targetMs + PROVISIONAL_ORDER_DRIFT_MS,
    );
    if (insertIdx < 0) baseBlocks.push(moved);
    else baseBlocks.splice(insertIdx, 0, moved);
  }

  const out: Message[] = [];
  for (const block of baseBlocks) {
    for (const msg of block.messages) out.push(msg);
  }
  return out;
}

/**
 * Retire stale `provisional: true` user input groups whose committed native turn has
 * already landed and received a causally subsequent assistant reply (even when the
 * runtime did not echo `operationId`/`sourceMessageId`), and keep any remaining
 * standalone provisional user turns from trailing behind strictly newer committed turns.
 */
export function reconcileStaleProvisionalUserMessages(messages: readonly Message[]): Message[] {
  let hasProvisionalUser = false;
  for (const msg of messages) {
    if (msg.provisional && isUserInputMessage(msg)) {
      hasProvisionalUser = true;
      break;
    }
  }
  if (!hasProvisionalUser) return messages as Message[];

  const { committed, provisional } = collectUserGroups(messages);
  const allProvisionalSourceOwners = new Map<string, ProvisionalUserGroup>();
  for (const group of provisional) {
    for (const srcId of group.sourceIds) {
      if (!allProvisionalSourceOwners.has(srcId)) allProvisionalSourceOwners.set(srcId, group);
    }
    for (const opId of group.operationIds) {
      if (!allProvisionalSourceOwners.has(opId)) allProvisionalSourceOwners.set(opId, group);
    }
  }

  const claimedCommitted = new Set<number>();
  const droppedIndices = new Set<number>();

  for (const prov of provisional) {
    if (!prov.at) continue;
    if (prov.normalizedText.length === 0 && prov.attachments.count === 0) continue;
    const pFloorSec = Math.floor(prov.at.ms / 1000) * 1000;

    for (let cIdx = 0; cIdx < committed.length; cIdx += 1) {
      if (claimedCommitted.has(cIdx)) continue;
      const comm = committed[cIdx]!;
      if (!comm.hasCommittedReply || !comm.at) continue;
      if (hasIdentityConflict(comm, prov, allProvisionalSourceOwners)) continue;
      if (!textMatches(comm, prov)) continue;
      if (!attachmentsMatch(comm.attachments, prov.attachments, prov.normalizedText.length > 0)) {
        continue;
      }
      if (
        comm.at.ms < pFloorSec - PROVISIONAL_BEFORE_COMMIT_MS ||
        comm.at.ms > prov.at.ms + PROVISIONAL_AFTER_COMMIT_MS
      ) {
        continue;
      }
      if (comm.latestReplyAt) {
        const minReplyAt = comm.latestReplyAt.wholeSecond ? pFloorSec : prov.at.ms;
        if (comm.latestReplyAt.ms < minReplyAt) continue;
      }
      claimedCommitted.add(cIdx);
      for (let idx = prov.startIdx; idx < prov.endIdx; idx += 1) {
        droppedIndices.add(idx);
      }
      break;
    }
  }

  const afterDrop =
    droppedIndices.size > 0
      ? messages.filter((_, idx) => !droppedIndices.has(idx))
      : (messages as Message[]);
  const reordered = reorderOutOfOrderProvisionalUserTurns(
    afterDrop === messages ? [...messages] : afterDrop,
  );
  if (droppedIndices.size === 0 && reordered.length === messages.length) {
    let identical = true;
    for (let i = 0; i < messages.length; i += 1) {
      if (reordered[i] !== messages[i]) {
        identical = false;
        break;
      }
    }
    if (identical) return messages as Message[];
  }
  return reordered;
}
