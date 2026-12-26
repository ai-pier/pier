import { basename } from 'node:path';
import type { ProviderProfile } from '@ai-pier/core';
import {
  normalizeCanonicalModel,
  resolveChannel,
  type ProjectKeyResolver,
} from '../attribution.ts';
import { nonNegativeInt, nullableNonNegativeInt, type UsageCallRecord } from '../model.ts';
import type { ScanWatermark } from '../store.ts';
import type { ParsedFileResult } from './claude.ts';
import { streamLinesIncremental } from './stream-lines.ts';

const CODEX_MARKERS = [
  Buffer.from('"session_meta"'),
  Buffer.from('"turn_context"'),
  Buffer.from('"token_usage_record"'),
  Buffer.from('"token_count"'),
] as const;

interface CodexParserState {
  nativeId?: string;
  cwd?: string;
  modelProvider?: string;
  lastModel?: string;
  forkedFromId?: string;
  repoUrl?: string;
  hasTokenUsageRecord?: boolean;
  lastTokenCountSig?: string;
}

export interface CodexParseContext {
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

function parseState(raw: string | null | undefined): CodexParserState {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as CodexParserState) : {};
  } catch {
    return {};
  }
}

function inferCodexNativeId(filePath: string): string {
  const base = basename(filePath, '.jsonl');
  // Typical rollout filename: rollout-2026-01-01T00-00-00-<uuid>
  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
  return uuidMatch ? uuidMatch[1] : base;
}

function extractCodexMetrics(usage: Record<string, unknown>): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number | null;
  totalTokens: number;
} {
  const rawInput = nonNegativeInt(usage.input_tokens);
  const cacheReadTokens = nonNegativeInt(usage.cached_input_tokens);
  const cacheWriteTokens = nonNegativeInt(usage.cache_write_input_tokens);
  // Codex `input_tokens` includes cached & cache_write tokens; subtract with non-negative clamp.
  const inputTokens = Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens);
  const outputTokens = nonNegativeInt(usage.output_tokens);
  const reasoningTokens = nullableNonNegativeInt(usage.reasoning_output_tokens);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  };
}

export async function parseCodexFileIncremental(ctx: CodexParseContext): Promise<ParsedFileResult> {
  const fallbackId = inferCodexNativeId(ctx.filePath);
  const prevState = ctx.forceFromStart ? {} : parseState(ctx.watermark?.parserStateJson);
  const previouslyHadTur = !ctx.forceFromStart && prevState.hasTokenUsageRecord === true;
  let state: CodexParserState = { ...prevState };
  const turCalls: UsageCallRecord[] = [];
  const tcCalls: UsageCallRecord[] = [];
  let jsonParseErrors = 0;

  const streamRes = await streamLinesIncremental(ctx.filePath, ctx.watermark?.inode, {
    startOffset: ctx.watermark?.byteOffset ?? 0,
    forceFromStart: ctx.forceFromStart,
    markers: CODEX_MARKERS,
    onTruncated() {
      state = {};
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
      const type = obj.type;
      const payload =
        obj.payload && typeof obj.payload === 'object'
          ? (obj.payload as Record<string, unknown>)
          : undefined;
      if (!payload) return;

      if (type === 'session_meta') {
        const id =
          (typeof payload.id === 'string' && payload.id.trim()) ||
          (typeof payload.session_id === 'string' && payload.session_id.trim()) ||
          undefined;
        if (id) state.nativeId = id;
        if (typeof payload.cwd === 'string' && payload.cwd.trim()) state.cwd = payload.cwd.trim();
        if (typeof payload.model_provider === 'string' && payload.model_provider.trim()) {
          state.modelProvider = payload.model_provider.trim();
        }
        if (typeof payload.forked_from_id === 'string' && payload.forked_from_id.trim()) {
          state.forkedFromId = payload.forked_from_id.trim();
        }
        const git =
          payload.git && typeof payload.git === 'object'
            ? (payload.git as Record<string, unknown>)
            : undefined;
        if (typeof git?.repository_url === 'string' && git.repository_url.trim()) {
          state.repoUrl = git.repository_url.trim();
        }
        const baseInstr =
          payload.base_instructions && typeof payload.base_instructions === 'object'
            ? (payload.base_instructions as Record<string, unknown>)
            : undefined;
        const prov =
          baseInstr?.provenance && typeof baseInstr.provenance === 'object'
            ? (baseInstr.provenance as Record<string, unknown>)
            : undefined;
        if (typeof prov?.model === 'string' && prov.model.trim() && !state.lastModel) {
          state.lastModel = prov.model.trim();
        }
        return;
      }

      if (type === 'turn_context') {
        if (typeof payload.model === 'string' && payload.model.trim()) {
          state.lastModel = payload.model.trim();
        }
        if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
          state.cwd = payload.cwd.trim();
        }
        return;
      }

      const makeRecord = (
        callKey: string,
        usageObj: Record<string, unknown>,
        sourceKind: string,
        modelOverride?: string,
      ): UsageCallRecord | undefined => {
        const metrics = extractCodexMetrics(usageObj);
        if (metrics.totalTokens === 0) return undefined;

        const tsRaw = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
        const tsMs = Number.isFinite(tsRaw) ? tsRaw : Date.now();
        const nativeId = state.nativeId || fallbackId;
        const sessionId = ctx.sourcePrefix
          ? `${ctx.sourcePrefix}.${nativeId}`
          : `${ctx.runtime}:${nativeId}`;
        const { rawModel, canonicalModel } = normalizeCanonicalModel(
          modelOverride || state.lastModel,
        );
        const sessionProviderId =
          ctx.sessionProviderById.get(sessionId) ?? ctx.sessionProviderById.get(nativeId);
        const channel = resolveChannel({
          runtime: ctx.runtime,
          rawModel,
          canonicalModel,
          codexModelProvider: state.modelProvider,
          sessionProviderId,
          providersById: ctx.providersById,
        });
        const projectKey = ctx.projectResolver.resolve(state.cwd, state.repoUrl);
        return {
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
          parentSessionId: null,
          projectKey,
          inputTokens: metrics.inputTokens,
          outputTokens: metrics.outputTokens,
          cacheReadTokens: metrics.cacheReadTokens,
          cacheWriteTokens: metrics.cacheWriteTokens,
          cacheWrite1hTokens: null,
          reasoningTokens: metrics.reasoningTokens,
          totalTokens: metrics.totalTokens,
          accuracy: 'exact',
          sourceFile: ctx.filePath,
          sourceKind,
        };
      };

      if (type === 'token_usage_record') {
        state.hasTokenUsageRecord = true;
        const usageObj =
          payload.usage && typeof payload.usage === 'object'
            ? (payload.usage as Record<string, unknown>)
            : undefined;
        if (!usageObj) return;
        const responseId =
          typeof payload.response_id === 'string' && payload.response_id.trim()
            ? payload.response_id.trim()
            : '';
        const nativeId =
          state.nativeId ||
          (typeof payload.session_id === 'string' && payload.session_id.trim()) ||
          (typeof payload.thread_id === 'string' && payload.thread_id.trim()) ||
          fallbackId;
        if (!state.nativeId) state.nativeId = nativeId;
        const ordinal =
          typeof obj.ordinal === 'number' && Number.isFinite(obj.ordinal)
            ? String(obj.ordinal)
            : String(lineStartOffset);
        const callKey = responseId ? `resp:${responseId}` : `codex:tur:${nativeId}:${ordinal}`;
        const modelOverride =
          typeof payload.model === 'string' && payload.model.trim()
            ? payload.model.trim()
            : undefined;
        const rec = makeRecord(callKey, usageObj, 'codex_token_usage_record', modelOverride);
        if (rec) turCalls.push(rec);
        return;
      }

      if (!state.hasTokenUsageRecord && type === 'event_msg' && payload.type === 'token_count') {
        const info =
          payload.info && typeof payload.info === 'object'
            ? (payload.info as Record<string, unknown>)
            : undefined;
        if (!info) return;
        const totalUsage =
          info.total_token_usage && typeof info.total_token_usage === 'object'
            ? (info.total_token_usage as Record<string, unknown>)
            : undefined;
        const lastUsage =
          info.last_token_usage && typeof info.last_token_usage === 'object'
            ? (info.last_token_usage as Record<string, unknown>)
            : undefined;
        if (!lastUsage) return;

        // Deduplicate repeated identical total_token_usage emissions and avoid forked_from_id cumulative double-count
        const sigSource = totalUsage ?? lastUsage;
        const sig = [
          nonNegativeInt(sigSource.input_tokens),
          nonNegativeInt(sigSource.cached_input_tokens),
          nonNegativeInt(sigSource.cache_write_input_tokens),
          nonNegativeInt(sigSource.output_tokens),
          nonNegativeInt(sigSource.reasoning_output_tokens),
          nonNegativeInt(sigSource.total_tokens),
        ].join(':');
        if (sig === state.lastTokenCountSig) return;
        state.lastTokenCountSig = sig;

        const nativeId = state.nativeId || fallbackId;
        const callKey = `codex:tc:${nativeId}:${sig}`;
        const rec = makeRecord(callKey, lastUsage, 'codex_token_count');
        if (rec) tcCalls.push(rec);
      }
    },
  });

  if (streamRes.truncated) {
    // If file was truncated mid-run, ensure we don't keep stale flags from pre-truncation
    state = { ...state };
  }

  const upgradedToTur = !previouslyHadTur && state.hasTokenUsageRecord === true;
  const calls = state.hasTokenUsageRecord ? turCalls : tcCalls;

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
    ...(upgradedToTur && { purgeSourceKind: 'codex_token_count' }),
    ...(parseErrors > 0 && { parseErrors }),
    ...(streamRes.skippedOversizedLines > 0 && {
      skippedOversizedLines: streamRes.skippedOversizedLines,
    }),
  };
}
