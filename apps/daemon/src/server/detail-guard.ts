import type { Detail, Message } from '@ai-pier/core';

/**
 * Default upper bound (in UTF-8 bytes) for unbounded `GET /api/sessions/:id` responses
 * when the caller omitted both `turns` and `full=1`. Prevents multi-tens-of-megabytes
 * synchronous JSON serialization from freezing the Node event loop.
 */
export const DEFAULT_UNBOUNDED_DETAIL_MAX_BYTES = 4 * 1024 * 1024;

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

/**
 * Fast O(N) byte-size estimate of a `Message` without invoking `JSON.stringify` on
 * potentially huge multi-megabyte payloads.
 */
export function estimateMessageBytes(message: Message): number {
  let bytes = 128 + message.id.length + Buffer.byteLength(message.text, 'utf8');
  const pres = message.presentation;
  if (!pres) return bytes;
  if (pres.kind === 'tool') {
    bytes += 96 + pres.name.length;
    if (pres.command?.text) bytes += Buffer.byteLength(pres.command.text, 'utf8');
    if (pres.input !== undefined) bytes += estimateUnknownBytes(pres.input, 0);
    if (pres.output !== undefined) bytes += estimateUnknownBytes(pres.output, 0);
    if (pres.changes) {
      for (const change of pres.changes) {
        bytes += 64 + change.path.length;
        if (change.diff) bytes += Buffer.byteLength(change.diff, 'utf8');
      }
    }
  } else if (pres.kind === 'card') {
    bytes += estimateUnknownBytes(pres.card, 0);
  } else if (pres.kind === 'notice' && pres.detail !== undefined) {
    bytes += estimateUnknownBytes(pres.detail, 0);
  }
  return bytes;
}

function estimateUnknownBytes(value: unknown, depth: number): number {
  if (value == null) return 4;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8') + 2;
  if (typeof value === 'number' || typeof value === 'boolean') return 8;
  if (depth >= 4) return 64;
  if (Array.isArray(value)) {
    let sum = 2;
    const sampleLimit = Math.min(value.length, 64);
    for (let i = 0; i < sampleLimit; i += 1) {
      sum += estimateUnknownBytes(value[i], depth + 1) + 1;
    }
    if (value.length > sampleLimit) {
      sum = Math.round((sum / sampleLimit) * value.length);
    }
    return sum;
  }
  if (typeof value === 'object') {
    let sum = 2;
    const entries = Object.entries(value as Record<string, unknown>);
    const sampleLimit = Math.min(entries.length, 64);
    for (let i = 0; i < sampleLimit; i += 1) {
      const [k, v] = entries[i]!;
      sum += k.length + 4 + estimateUnknownBytes(v, depth + 1);
    }
    if (entries.length > sampleLimit) {
      sum = Math.round((sum / sampleLimit) * entries.length);
    }
    return sum;
  }
  return 16;
}

/**
 * Guard unbounded `GET /api/sessions/:id` responses (no `turns` and no `full=1`).
 * Keeps the most recent messages that fit within `maxBytes` and attaches explicit
 * `truncated` metadata so callers know to request `?turns=<n>&toolBodies=on-demand` or `?full=1`.
 */
export function guardUnboundedDetailResponse(
  detail: Detail,
  maxBytes: number = DEFAULT_UNBOUNDED_DETAIL_MAX_BYTES,
): { detail: GuardedDetail; truncated: boolean } {
  const messages = detail.messages;
  if (messages.length === 0) return { detail, truncated: false };

  const sizes = new Array<number>(messages.length);
  let totalBytes = 1024;
  for (let i = 0; i < messages.length; i += 1) {
    const size = estimateMessageBytes(messages[i]!);
    sizes[i] = size;
    totalBytes += size;
  }
  if (totalBytes <= maxBytes) {
    return { detail, truncated: false };
  }

  let keptBytes = 1024;
  let startIndex = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const nextSize = sizes[i]!;
    if (keptBytes + nextSize > maxBytes && startIndex < messages.length) {
      break;
    }
    keptBytes += nextSize;
    startIndex = i;
  }

  const keptMessages = messages.slice(startIndex);
  const keptTurnIds = new Set(
    keptMessages.map((m) => m.turnId).filter((id): id is string => typeof id === 'string'),
  );
  const keptTurns = detail.turns?.filter((t) => keptTurnIds.has(t.id));

  return {
    truncated: true,
    detail: {
      ...detail,
      messages: keptMessages,
      ...(keptTurns ? { turns: keptTurns } : {}),
      truncated: {
        reason: 'payload_limit_exceeded',
        totalMessages: messages.length,
        returnedMessages: keptMessages.length,
        estimatedBytes: totalBytes,
        maxBytes,
        hint: 'Pass ?turns=<n>&toolBodies=on-demand for windowed pagination or ?full=1 for complete history.',
      },
    },
  };
}
