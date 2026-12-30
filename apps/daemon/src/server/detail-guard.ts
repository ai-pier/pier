import type { Detail, FileChange, Message, Presentation } from '@ai-pier/core';

/**
 * Default upper bound (in UTF-8 bytes) for unbounded `GET /api/sessions/:id` responses
 * when the caller omitted both `turns` and `full=1`. Prevents multi-tens-of-megabytes
 * synchronous JSON serialization from freezing the Node event loop.
 */
export const DEFAULT_UNBOUNDED_DETAIL_MAX_BYTES = 4 * 1024 * 1024;

const TRUNCATION_HINT =
  'Pass ?turns=<n>&toolBodies=on-demand for windowed pagination or ?full=1 for complete history.';
const TRUNCATED_TEXT_SUFFIX = '\n…[truncated]';
const OMITTED_TOOL_BODY_NOTE =
  '[tool body omitted: payload exceeded response size guard; fetch via ?turns=<n>&toolBodies=on-demand or ?full=1]';

export interface DetailTruncationMeta {
  reason: 'payload_limit_exceeded';
  totalMessages: number;
  returnedMessages: number;
  estimatedBytes: number;
  maxBytes: number;
  hint: string;
}

export type GuardedDetail = Detail & {
  truncated?: DetailTruncationMeta;
};

function estimateStringJsonBytes(value: string, remainingBudget?: number): number {
  if (remainingBudget !== undefined && value.length + 2 > remainingBudget) {
    return remainingBudget + 1;
  }
  const utf8 = Buffer.byteLength(value, 'utf8');
  if (remainingBudget !== undefined && utf8 + 2 > remainingBudget) {
    return remainingBudget + 1;
  }
  let extra = 2;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c || (code >= 0x08 && code <= 0x0d && code !== 0x0b)) {
      extra += 1;
    } else if (code < 0x20) {
      extra += 5;
    } else if (code >= 0xd800 && code <= 0xdfff) {
      // Account conservatively for any lone UTF-16 surrogate JSON escape (\udxxx).
      extra += 3;
    }
    if (remainingBudget !== undefined && utf8 + extra > remainingBudget) {
      return remainingBudget + 1;
    }
  }
  return utf8 + extra;
}

/**
 * Iterative, non-sampling JSON UTF-8 byte estimator that walks every serializable
 * property (including `FileChange.before`, `FileChange.after`, tool `input`/`output`,
 * `card`, `attachment`, `plan`, `questions`, `notice`, and envelope fields) with
 * optional early-exit once `limit` is exceeded.
 */
function estimateJsonBytesBounded(root: unknown, limit: number): number {
  const stack: unknown[] = [root];
  let total = 0;

  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null) {
      total += 4;
    } else if (typeof value === 'string') {
      total += estimateStringJsonBytes(value, limit - total);
    } else if (typeof value === 'number') {
      total += Number.isFinite(value) ? String(value).length : 4;
    } else if (typeof value === 'boolean') {
      total += value ? 4 : 5;
    } else if (Array.isArray(value)) {
      total += 2;
      if (value.length > 1) total += value.length - 1;
      for (let i = value.length - 1; i >= 0; i -= 1) {
        const item = value[i];
        stack.push(
          item === undefined || typeof item === 'function' || typeof item === 'symbol'
            ? null
            : item,
        );
      }
    } else if (typeof value === 'object') {
      total += 2;
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      let emitted = 0;
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i]!;
        const prop = record[key];
        if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue;
        emitted += 1;
        total += estimateStringJsonBytes(key, limit - total) + 1;
        if (emitted > 1) total += 1;
        if (total > limit) return total;
        stack.push(prop);
      }
    } else {
      total += 4;
    }
    if (total > limit) return total;
  }
  return total;
}

/**
 * Complete UTF-8 JSON byte-size estimate of a `Message` covering all serializable
 * fields (`text`, `FileChange.before`/`after`/`diff`, tool `input`/`output`, cards,
 * plans, questions, attachments, notices) without stringifying multi-megabyte payloads.
 */
export function estimateMessageBytes(message: Message): number {
  return estimateJsonBytesBounded(message, Number.POSITIVE_INFINITY);
}

function truncateUtf8ToBudget(text: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 2) return '';
  if (estimateStringJsonBytes(text, maxJsonBytes) <= maxJsonBytes) return text;
  const suffix =
    estimateStringJsonBytes(TRUNCATED_TEXT_SUFFIX, maxJsonBytes) < maxJsonBytes
      ? TRUNCATED_TEXT_SUFFIX
      : '';
  const targetBytes = Math.max(0, maxJsonBytes - estimateStringJsonBytes(suffix) + 2);
  if (targetBytes <= 2) return suffix ? suffix.trimStart() : '';

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = text.slice(0, mid) + suffix;
    if (estimateStringJsonBytes(candidate, maxJsonBytes) <= maxJsonBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let cut = low;
  // Never split a UTF-16 surrogate pair at the boundary.
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return text.slice(0, cut) + suffix;
}

function compactFileChanges(changes: readonly FileChange[]): FileChange[] {
  return changes.map((change) => ({
    path: change.path,
    ...(change.kind ? { kind: change.kind } : {}),
    ...(change.movePath ? { movePath: change.movePath } : {}),
  }));
}

function compactPresentation(presentation: Presentation, budgetBytes: number): Presentation {
  if (estimateJsonBytesBounded(presentation, budgetBytes) <= budgetBytes) {
    return presentation;
  }
  if (presentation.kind === 'tool') {
    const slimCommand =
      presentation.command !== undefined
        ? {
            text: truncateUtf8ToBudget(
              presentation.command.text,
              Math.min(512, Math.max(64, Math.floor(budgetBytes / 4))),
            ),
            ...(presentation.command.title ? { title: presentation.command.title } : {}),
          }
        : undefined;
    const slimChanges = presentation.changes ? compactFileChanges(presentation.changes) : undefined;
    const compactTool: Presentation = {
      kind: 'tool',
      name: presentation.name,
      status: presentation.status,
      ...(presentation.actionKind ? { actionKind: presentation.actionKind } : {}),
      ...(presentation.readPath ? { readPath: presentation.readPath } : {}),
      ...(presentation.callId ? { callId: presentation.callId } : {}),
      ...(presentation.durationMs !== undefined ? { durationMs: presentation.durationMs } : {}),
      ...(presentation.exitCode !== undefined ? { exitCode: presentation.exitCode } : {}),
      ...(presentation.bodyRef ? { bodyRef: presentation.bodyRef } : {}),
      ...(slimCommand ? { command: slimCommand } : {}),
      ...(slimChanges ? { changes: slimChanges } : {}),
      ...(presentation.output !== undefined && !presentation.bodyRef
        ? { output: OMITTED_TOOL_BODY_NOTE }
        : {}),
    };
    if (estimateJsonBytesBounded(compactTool, budgetBytes) <= budgetBytes) {
      return compactTool;
    }
    // Extreme case (e.g. thousands of changed files): drop inline changes/command too.
    return {
      kind: 'tool',
      name: presentation.name,
      status: presentation.status,
      ...(presentation.callId ? { callId: presentation.callId } : {}),
      ...(presentation.bodyRef ? { bodyRef: presentation.bodyRef } : {}),
    };
  }
  if (presentation.kind === 'card') {
    return {
      kind: 'card',
      card: {
        type: presentation.card.type,
        version: presentation.card.version,
        summary: truncateUtf8ToBudget(presentation.card.summary, Math.min(512, budgetBytes)),
        data: null,
      },
    };
  }
  if (presentation.kind === 'notice') {
    return {
      kind: 'notice',
      title: truncateUtf8ToBudget(presentation.title, Math.min(512, budgetBytes)),
      ...(presentation.status ? { status: presentation.status } : {}),
    };
  }
  if (presentation.kind === 'attachment') {
    return {
      kind: 'attachment',
      ...(presentation.mediaType ? { mediaType: presentation.mediaType } : {}),
      ...(presentation.name ? { name: presentation.name } : {}),
      ...(presentation.imageKey ? { imageKey: presentation.imageKey } : {}),
      ...(presentation.imageSource ? { imageSource: presentation.imageSource } : {}),
    };
  }
  if (presentation.kind === 'plan') {
    return { kind: 'plan', steps: [] };
  }
  if (presentation.kind === 'questions') {
    return {
      kind: 'questions',
      items: [],
      ...(presentation.status ? { status: presentation.status } : {}),
    };
  }
  return presentation;
}

function compactMessageToBudget(message: Message, budgetBytes: number): Message | undefined {
  if (budgetBytes < 64) return undefined;
  let next: Message = message;
  if (next.presentation) {
    const presBudget = Math.max(128, Math.floor(budgetBytes / 2));
    const compactedPres = compactPresentation(next.presentation, presBudget);
    if (compactedPres !== next.presentation) {
      next = { ...next, presentation: compactedPres };
    }
  }
  if (estimateJsonBytesBounded(next, budgetBytes) <= budgetBytes) {
    return next;
  }
  const withoutText: Message = { ...next, text: '' };
  const shellBytes = estimateJsonBytesBounded(withoutText, budgetBytes + 1);
  if (shellBytes > budgetBytes) {
    // Strip presentation if even the compacted presentation alone exceeds budget.
    if (next.presentation) {
      const stripped: Message = { ...next, presentation: undefined, text: '' };
      const strippedBytes = estimateJsonBytesBounded(stripped, budgetBytes + 1);
      if (strippedBytes <= budgetBytes) {
        const textBudget = Math.max(0, budgetBytes - strippedBytes + 2);
        return { ...stripped, text: truncateUtf8ToBudget(message.text, textBudget) };
      }
    }
    return undefined;
  }
  const textBudget = Math.max(0, budgetBytes - shellBytes + 2);
  const truncated: Message = {
    ...next,
    text: truncateUtf8ToBudget(next.text, textBudget),
  };
  return estimateJsonBytesBounded(truncated, budgetBytes) <= budgetBytes ? truncated : undefined;
}

function exactJsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function buildGuardedCandidate(
  detail: Detail,
  keptMessages: readonly Message[],
  totalMessages: number,
  estimatedBytes: number,
  maxBytes: number,
  includeTurns: boolean,
  includePendingOutputs: boolean,
): GuardedDetail {
  const keptTurnIds = includeTurns
    ? new Set(
        keptMessages.map((m) => m.turnId).filter((id): id is string => typeof id === 'string'),
      )
    : undefined;
  const keptTurns =
    includeTurns && detail.turns ? detail.turns.filter((t) => keptTurnIds!.has(t.id)) : undefined;
  const { turns: _omitTurns, pendingOutputs: _omitPending, ...rest } = detail;
  return {
    ...rest,
    messages: [...keptMessages],
    ...(keptTurns ? { turns: keptTurns } : {}),
    ...(includePendingOutputs && detail.pendingOutputs
      ? { pendingOutputs: detail.pendingOutputs }
      : {}),
    truncated: {
      reason: 'payload_limit_exceeded',
      totalMessages,
      returnedMessages: keptMessages.length,
      estimatedBytes,
      maxBytes,
      hint: TRUNCATION_HINT,
    },
  };
}

/**
 * Guard unbounded `GET /api/sessions/:id` responses (no `turns` and no `full=1`).
 *
 * Guarantees the actual serialized JSON UTF-8 byte length is strictly `<= maxBytes`
 * while preserving as many most-recent messages as fit, compacting an oversized tail
 * message (stripping bulky tool bodies/`FileChange.before`/`after` while retaining
 * `bodyRef` and structural metadata) instead of bypassing the cap.
 */
export function guardUnboundedDetailResponse(
  detail: Detail,
  maxBytes: number = DEFAULT_UNBOUNDED_DETAIL_MAX_BYTES,
): { detail: GuardedDetail; truncated: boolean } {
  const messages = detail.messages;
  if (estimateJsonBytesBounded(detail, maxBytes) <= maxBytes) {
    if (exactJsonBytes(detail) <= maxBytes) {
      return { detail, truncated: false };
    }
  }

  const totalEstimatedBytes = estimateJsonBytesBounded(detail, Number.POSITIVE_INFINITY);
  let includePendingOutputs = Boolean(detail.pendingOutputs?.length);
  let baseCandidate = buildGuardedCandidate(
    detail,
    [],
    messages.length,
    totalEstimatedBytes,
    maxBytes,
    false,
    includePendingOutputs,
  );
  let baseBytes = exactJsonBytes(baseCandidate);
  if (baseBytes > maxBytes && includePendingOutputs) {
    includePendingOutputs = false;
    baseCandidate = buildGuardedCandidate(
      detail,
      [],
      messages.length,
      totalEstimatedBytes,
      maxBytes,
      false,
      false,
    );
    baseBytes = exactJsonBytes(baseCandidate);
  }

  const turnsOverheadById = new Map<string, number>();
  if (detail.turns) {
    for (const turn of detail.turns) {
      turnsOverheadById.set(turn.id, estimateJsonBytesBounded(turn, maxBytes) + 1);
    }
  }

  const availableForMessages = Math.max(0, maxBytes - baseBytes);
  let keptBytes = 0;
  const accountedTurns = new Set<string>();
  const keptReversed: Message[] = [];

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    const turnExtra =
      msg.turnId && !accountedTurns.has(msg.turnId) ? (turnsOverheadById.get(msg.turnId) ?? 0) : 0;
    const msgBudgetRemaining = availableForMessages - keptBytes - turnExtra - 1;
    const msgBytes = estimateJsonBytesBounded(msg, Math.max(0, msgBudgetRemaining) + 1);

    if (msgBytes <= msgBudgetRemaining) {
      keptReversed.push(msg);
      keptBytes += msgBytes + 1 + turnExtra;
      if (msg.turnId) accountedTurns.add(msg.turnId);
      continue;
    }

    if (keptReversed.length === 0 && msgBudgetRemaining >= 64) {
      const compacted = compactMessageToBudget(msg, msgBudgetRemaining);
      if (compacted) {
        keptReversed.push(compacted);
        keptBytes += estimateJsonBytesBounded(compacted, msgBudgetRemaining) + 1 + turnExtra;
        if (compacted.turnId) accountedTurns.add(compacted.turnId);
      }
    }
    break;
  }

  const keptMessages = keptReversed.reverse();
  let includeTurns = Boolean(detail.turns?.length);
  let candidate = buildGuardedCandidate(
    detail,
    keptMessages,
    messages.length,
    totalEstimatedBytes,
    maxBytes,
    includeTurns,
    includePendingOutputs,
  );
  let actualBytes = exactJsonBytes(candidate);

  // Authoritative hard-cap enforcement on actual serialized JSON byte length.
  while (actualBytes > maxBytes) {
    if (keptMessages.length > 1) {
      keptMessages.shift();
    } else if (keptMessages.length === 1) {
      const overhead = actualBytes - exactJsonBytes(keptMessages[0]!);
      const tighterBudget = Math.max(0, maxBytes - overhead - 16);
      const reCompacted =
        tighterBudget >= 64 ? compactMessageToBudget(keptMessages[0]!, tighterBudget) : undefined;
      if (reCompacted && exactJsonBytes(reCompacted) < exactJsonBytes(keptMessages[0]!)) {
        keptMessages[0] = reCompacted;
      } else {
        keptMessages.length = 0;
      }
    } else if (includeTurns) {
      includeTurns = false;
    } else if (includePendingOutputs) {
      includePendingOutputs = false;
    } else {
      break;
    }
    candidate = buildGuardedCandidate(
      detail,
      keptMessages,
      messages.length,
      totalEstimatedBytes,
      maxBytes,
      includeTurns,
      includePendingOutputs,
    );
    actualBytes = exactJsonBytes(candidate);
  }

  return {
    truncated: true,
    detail: candidate,
  };
}
