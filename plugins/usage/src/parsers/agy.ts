import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { ProviderProfile } from '@ai-pier/core';
import {
  normalizeCanonicalModel,
  resolveChannel,
  type ProjectKeyResolver,
} from '../attribution.ts';
import { nonNegativeInt, type UsageCallRecord } from '../model.ts';
import type { ScanWatermark } from '../store.ts';
import type { ParsedFileResult } from './claude.ts';
import { streamLinesIncremental } from './stream-lines.ts';

const AGY_MARKERS = [
  Buffer.from('"input_tokens"'),
  Buffer.from('"output_tokens"'),
  Buffer.from('"CHECKPOINT"'),
  Buffer.from('"model"'),
] as const;

const NON_TERMINAL_STATUSES = new Set(['RUNNING', 'PENDING', 'IN_PROGRESS', 'QUEUED']);

interface AgyParserState {
  lastModel?: string;
}

export interface AgyConversationMeta {
  parentConversationId?: string;
  cwd?: string;
}

export interface AgyParseContext {
  filePath: string;
  conversationId: string;
  runtime: string;
  sourcePrefix?: string;
  deviceId: string;
  watermark?: ScanWatermark;
  forceFromStart?: boolean;
  meta?: AgyConversationMeta;
  providersById: ReadonlyMap<string, ProviderProfile>;
  sessionProviderById: ReadonlyMap<string, string>;
  projectResolver: ProjectKeyResolver;
}

function parseState(raw: string | null | undefined): AgyParserState {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as AgyParserState) : {};
  } catch {
    return {};
  }
}

function extractCwdFromWorkspaceUris(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const candidates: string[] = [];
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === 'string' && item.trim()) candidates.push(item.trim());
        }
      }
    } catch {
      /* fall back */
    }
  } else {
    candidates.push(trimmed);
  }
  for (const item of candidates) {
    if (item.startsWith('file://')) {
      try {
        return fileURLToPath(item);
      } catch {
        continue;
      }
    }
    if (item.startsWith('/')) return item;
  }
  return undefined;
}

/**
 * Read-only lookup of Agy App's `conversation_summaries.db` to recover subagent parent links
 * and workspace directories so subagent conversations are attributed cleanly without leakage.
 */
export function readAgyConversationMetadata(rootDir: string): Map<string, AgyConversationMeta> {
  const result = new Map<string, AgyConversationMeta>();
  const dbPath = join(rootDir, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return result;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    const directParent = new Map<string, string>();

    if (tables.has('conversation_summaries')) {
      const rows = db
        .prepare(
          'SELECT conversation_id, parent_conversation_id, workspace_uris FROM conversation_summaries',
        )
        .all() as Array<{
        conversation_id: string;
        parent_conversation_id: string | null;
        workspace_uris: string | null;
      }>;
      for (const row of rows) {
        if (!row.conversation_id) continue;
        const parent = row.parent_conversation_id?.trim() || undefined;
        if (parent && parent !== row.conversation_id) {
          directParent.set(row.conversation_id, parent);
        }
        const cwd = extractCwdFromWorkspaceUris(row.workspace_uris ?? undefined);
        result.set(row.conversation_id, {
          ...(parent && { parentConversationId: parent }),
          ...(cwd && { cwd }),
        });
      }
    }

    if (tables.has('conversation_parents')) {
      const rows = db
        .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
        .all() as Array<{ conversation_id: string; parent_id: string }>;
      for (const row of rows) {
        if (!row.conversation_id || !row.parent_id || row.conversation_id === row.parent_id) {
          continue;
        }
        if (!directParent.has(row.conversation_id)) {
          directParent.set(row.conversation_id, row.parent_id);
        }
        const existing = result.get(row.conversation_id) ?? {};
        if (!existing.parentConversationId) {
          existing.parentConversationId = row.parent_id;
          result.set(row.conversation_id, existing);
        }
      }
    }

    // Resolve multi-level subagents to their root conversation and inherit workspace cwd when missing.
    for (const [convId, meta] of result.entries()) {
      let cur = meta.parentConversationId;
      const visited = new Set<string>([convId]);
      let rootParent = cur;
      let inheritedCwd = meta.cwd;
      while (cur && !visited.has(cur)) {
        visited.add(cur);
        rootParent = cur;
        if (!inheritedCwd) inheritedCwd = result.get(cur)?.cwd;
        cur = directParent.get(cur);
      }
      if (rootParent) meta.parentConversationId = rootParent;
      if (inheritedCwd) meta.cwd = inheritedCwd;
    }
  } catch {
    // Graceful degradation if DB is locked, absent, or uses an older schema.
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
  return result;
}

export async function parseAgyFileIncremental(ctx: AgyParseContext): Promise<ParsedFileResult> {
  const state: AgyParserState = parseState(ctx.watermark?.parserStateJson);
  const calls: UsageCallRecord[] = [];
  const convId = ctx.conversationId;
  const sessionId = ctx.sourcePrefix ? `${ctx.sourcePrefix}.${convId}` : `${ctx.runtime}:${convId}`;
  const parentConvId =
    ctx.meta?.parentConversationId && ctx.meta.parentConversationId !== convId
      ? ctx.meta.parentConversationId
      : undefined;
  const parentSessionId = parentConvId
    ? ctx.sourcePrefix
      ? `${ctx.sourcePrefix}.${parentConvId}`
      : `${ctx.runtime}:${parentConvId}`
    : null;
  const projectKey = ctx.projectResolver.resolve(ctx.meta?.cwd);
  let jsonParseErrors = 0;

  const streamRes = await streamLinesIncremental(ctx.filePath, ctx.watermark?.inode, {
    startOffset: ctx.watermark?.byteOffset ?? 0,
    forceFromStart: ctx.forceFromStart,
    markers: AGY_MARKERS,
    onTruncated() {
      state.lastModel = undefined;
    },
    onLine(line, lineStartOffset) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        jsonParseErrors++;
        return;
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        jsonParseErrors++;
        return;
      }

      const status = typeof obj.status === 'string' ? obj.status.trim().toUpperCase() : '';
      if (NON_TERMINAL_STATUSES.has(status)) {
        // Hold watermark before an in-progress trailing line so next scan captures its finalized totals.
        return 'stop_before';
      }

      if (typeof obj.model === 'string' && obj.model.trim()) {
        state.lastModel = obj.model.trim();
      }

      const stepType = typeof obj.type === 'string' && obj.type.trim() ? obj.type.trim() : 'STEP';
      const inputTokens = nonNegativeInt(obj.input_tokens);
      const outputTokens = nonNegativeInt(obj.output_tokens);
      const cacheReadTokens = nonNegativeInt(obj.cache_read_tokens);
      const totalTokens = inputTokens + outputTokens + cacheReadTokens;
      if (totalTokens === 0) return;

      const modelRaw =
        (typeof obj.model === 'string' && obj.model.trim()) || state.lastModel || 'unknown';
      const { rawModel, canonicalModel } = normalizeCanonicalModel(modelRaw);

      const createdAt = typeof obj.created_at === 'string' ? obj.created_at.trim() : '';
      const parsedTs = createdAt ? Date.parse(createdAt) : NaN;
      const tsMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
      const stepIndex =
        typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
          ? String(obj.step_index)
          : String(lineStartOffset);
      const callKey = `agy:${convId}:${stepType}:${stepIndex}:${createdAt || String(tsMs)}`;

      const sessionProviderId =
        ctx.sessionProviderById.get(sessionId) ??
        (parentSessionId ? ctx.sessionProviderById.get(parentSessionId) : undefined) ??
        ctx.sessionProviderById.get(convId) ??
        (parentConvId ? ctx.sessionProviderById.get(parentConvId) : undefined);

      const channel = resolveChannel({
        runtime: ctx.runtime,
        rawModel,
        canonicalModel,
        sessionProviderId,
        providersById: ctx.providersById,
      });

      calls.push({
        callKey,
        tsMs,
        runtime: ctx.runtime,
        channelId: channel.channelId,
        channelKind: channel.channelKind,
        ...(channel.wireApi && { wireApi: channel.wireApi }),
        ...(channel.endpointHost && { endpointHost: channel.endpointHost }),
        rawModel,
        canonicalModel,
        deviceId: ctx.deviceId,
        sessionId,
        parentSessionId,
        projectKey,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: null,
        reasoningTokens: null,
        totalTokens,
        accuracy: 'exact',
        sourceFile: ctx.filePath,
        sourceKind: 'agy_transcript',
      });
    },
  });

  const parseErrors = streamRes.malformedLines + jsonParseErrors;
  return {
    calls,
    nextWatermark: {
      inode: streamRes.inode,
      byteOffset: streamRes.nextOffset,
      fileSize: streamRes.fileSize,
      mtimeMs: streamRes.mtimeMs,
      parserStateJson: JSON.stringify(state),
    },
    truncated: streamRes.truncated,
    ...(parseErrors > 0 && { parseErrors }),
    ...(streamRes.skippedOversizedLines > 0 && {
      skippedOversizedLines: streamRes.skippedOversizedLines,
    }),
  };
}
