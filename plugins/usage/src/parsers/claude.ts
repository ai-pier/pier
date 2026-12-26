import { basename, dirname, sep } from 'node:path';
import type { ProviderProfile } from '@ai-pier/core';
import {
  normalizeCanonicalModel,
  resolveChannel,
  type ProjectKeyResolver,
} from '../attribution.ts';
import { nonNegativeInt, nullableNonNegativeInt, type UsageCallRecord } from '../model.ts';
import type { ScanWatermark } from '../store.ts';
import { streamLinesIncremental } from './stream-lines.ts';

const CLAUDE_MARKERS = [Buffer.from('"usage"')] as const;

interface ClaudeParserState {
  nativeId?: string;
  parentNativeId?: string;
  cwd?: string;
}

export interface ClaudeParseContext {
  filePath: string;
  runtime: string;
  sourcePrefix?: string;
  deviceId: string;
  watermark?: ScanWatermark;
  forceFromStart?: boolean;
  providersById: ReadonlyMap<string, ProviderProfile>;
  sessionProviderById: ReadonlyMap<string, string>;
  projectResolver: ProjectKeyResolver;
}

export interface ParsedFileResult {
  calls: UsageCallRecord[];
  nextWatermark: Omit<ScanWatermark, 'filePath' | 'runtime' | 'rootDir' | 'updatedAt'>;
  truncated: boolean;
  purgeSourceKind?: string;
  /** Number of non-trailing malformed/corrupt JSONL lines encountered during parsing. */
  parseErrors?: number;
  /** Number of lines exceeding `maxLineBytes` skipped during parsing. */
  skippedOversizedLines?: number;
}

function inferClaudeIdsFromPath(filePath: string): {
  nativeId: string;
  parentNativeId?: string;
} {
  const fileBase = basename(filePath, '.jsonl');
  const parentDir = dirname(filePath);
  if (basename(parentDir) === 'subagents') {
    const grandParent = basename(dirname(parentDir));
    return {
      nativeId: fileBase,
      parentNativeId: grandParent || undefined,
    };
  }
  return { nativeId: fileBase };
}

function parseState(raw: string | null | undefined): ClaudeParserState {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as ClaudeParserState) : {};
  } catch {
    return {};
  }
}

function maxNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

export async function parseClaudeFileIncremental(
  ctx: ClaudeParseContext,
): Promise<ParsedFileResult> {
  const pathIds = inferClaudeIdsFromPath(ctx.filePath);
  const initial = parseState(ctx.watermark?.parserStateJson);
  const state: ClaudeParserState = {
    nativeId: initial.nativeId ?? pathIds.nativeId,
    parentNativeId: initial.parentNativeId ?? pathIds.parentNativeId,
    cwd: initial.cwd,
  };
  const isSubagentPath = ctx.filePath.split(sep).includes('subagents');
  const byCallKey = new Map<string, UsageCallRecord>();
  let jsonParseErrors = 0;

  const streamRes = await streamLinesIncremental(ctx.filePath, ctx.watermark?.inode, {
    startOffset: ctx.watermark?.byteOffset ?? 0,
    forceFromStart: ctx.forceFromStart,
    markers: CLAUDE_MARKERS,
    onTruncated() {
      state.nativeId = pathIds.nativeId;
      state.parentNativeId = pathIds.parentNativeId;
      state.cwd = undefined;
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

      if (typeof obj.cwd === 'string' && obj.cwd.trim()) {
        state.cwd = obj.cwd.trim();
      }
      if (typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
        if (isSubagentPath || obj.isSidechain === true) {
          if (!state.parentNativeId && obj.sessionId.trim() !== state.nativeId) {
            state.parentNativeId = obj.sessionId.trim();
          }
          if (typeof obj.agentId === 'string' && obj.agentId.trim()) {
            state.nativeId = obj.agentId.trim();
          }
        } else {
          state.nativeId = obj.sessionId.trim();
        }
      }

      const message = obj.message as Record<string, unknown> | undefined;
      if (!message || typeof message !== 'object') return;
      const usage = message.usage as Record<string, unknown> | undefined;
      if (!usage || typeof usage !== 'object') return;

      const rawModelStr = typeof message.model === 'string' ? message.model.trim() : '';
      if (rawModelStr.toLowerCase() === '<synthetic>') return;

      const inputTokens = nonNegativeInt(usage.input_tokens);
      const outputTokens = nonNegativeInt(usage.output_tokens);
      const cacheReadTokens = nonNegativeInt(usage.cache_read_input_tokens);
      const cacheCreationObj =
        usage.cache_creation && typeof usage.cache_creation === 'object'
          ? (usage.cache_creation as Record<string, unknown>)
          : undefined;
      const eph5m = nonNegativeInt(cacheCreationObj?.ephemeral_5m_input_tokens);
      const eph1hRaw = nullableNonNegativeInt(cacheCreationObj?.ephemeral_1h_input_tokens);
      const cacheWriteTokens =
        typeof usage.cache_creation_input_tokens === 'number'
          ? nonNegativeInt(usage.cache_creation_input_tokens)
          : eph5m + (eph1hRaw ?? 0);
      const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

      // Filter API error 0-token placeholder lines and empty records
      if (obj.isApiErrorMessage === true && totalTokens === 0) return;
      if (totalTokens === 0) return;

      const outputDetails =
        usage.output_tokens_details && typeof usage.output_tokens_details === 'object'
          ? (usage.output_tokens_details as Record<string, unknown>)
          : undefined;
      const reasoningTokens = nullableNonNegativeInt(outputDetails?.thinking_tokens);

      const tsRaw = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
      const tsMs = Number.isFinite(tsRaw) ? tsRaw : Date.now();

      const nativeId = state.nativeId || pathIds.nativeId;
      const parentNativeId =
        state.parentNativeId && state.parentNativeId !== nativeId
          ? state.parentNativeId
          : undefined;
      const sessionId = ctx.sourcePrefix
        ? `${ctx.sourcePrefix}.${nativeId}`
        : `${ctx.runtime}:${nativeId}`;
      const parentSessionId = parentNativeId
        ? ctx.sourcePrefix
          ? `${ctx.sourcePrefix}.${parentNativeId}`
          : `${ctx.runtime}:${parentNativeId}`
        : null;

      const msgId = typeof message.id === 'string' && message.id.trim() ? message.id.trim() : '';
      const callKey = msgId ? `resp:${msgId}` : `claude:${sessionId}:${lineStartOffset}`;

      const { rawModel, canonicalModel } = normalizeCanonicalModel(rawModelStr);
      const sessionProviderId =
        ctx.sessionProviderById.get(sessionId) ??
        (parentSessionId ? ctx.sessionProviderById.get(parentSessionId) : undefined) ??
        ctx.sessionProviderById.get(nativeId) ??
        (parentNativeId ? ctx.sessionProviderById.get(parentNativeId) : undefined);

      const channel = resolveChannel({
        runtime: ctx.runtime,
        rawModel,
        canonicalModel,
        sessionProviderId,
        providersById: ctx.providersById,
      });

      const projectKey = ctx.projectResolver.resolve(state.cwd);
      const existing = byCallKey.get(callKey);
      if (existing) {
        existing.inputTokens = Math.max(existing.inputTokens, inputTokens);
        existing.outputTokens = Math.max(existing.outputTokens, outputTokens);
        existing.cacheReadTokens = Math.max(existing.cacheReadTokens, cacheReadTokens);
        existing.cacheWriteTokens = Math.max(existing.cacheWriteTokens, cacheWriteTokens);
        existing.cacheWrite1hTokens = maxNullable(existing.cacheWrite1hTokens, eph1hRaw);
        existing.reasoningTokens = maxNullable(existing.reasoningTokens, reasoningTokens);
        existing.totalTokens =
          existing.inputTokens +
          existing.outputTokens +
          existing.cacheReadTokens +
          existing.cacheWriteTokens;
        if (existing.rawModel === 'unknown' && rawModel !== 'unknown') {
          existing.rawModel = rawModel;
          existing.canonicalModel = canonicalModel;
        }
      } else {
        byCallKey.set(callKey, {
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
          cacheWriteTokens,
          cacheWrite1hTokens: eph1hRaw,
          reasoningTokens,
          totalTokens,
          accuracy: 'exact',
          sourceFile: ctx.filePath,
          sourceKind: 'claude_jsonl',
        });
      }
    },
  });

  if (streamRes.truncated) {
    // State was built from startOffset=0 inside streamLinesIncremental; keep fresh state.
  }

  const parseErrors = streamRes.malformedLines + jsonParseErrors;
  return {
    calls: [...byCallKey.values()],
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
