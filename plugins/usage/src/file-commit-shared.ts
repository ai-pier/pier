import { nonNegativeInt, type UsageCallRecord } from './model.ts';
import { maxNullable } from './store-helpers.ts';

export interface NormalizedCall {
  callKey: string;
  tsMs: number;
  runtime: string;
  channelId: string;
  channelKind: string;
  wireApi: string | null;
  endpointHost: string | null;
  rawModel: string;
  canonicalModel: string;
  deviceId: string;
  sessionId: string;
  parentSessionId: string | null;
  projectKey: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number | null;
  reasoning: number | null;
  total: number;
  accuracy: string;
  sourceFile: string | null;
  sourceKind: string;
}

export function normalizeCall(rec: UsageCallRecord): NormalizedCall {
  const input = nonNegativeInt(rec.inputTokens);
  const output = nonNegativeInt(rec.outputTokens);
  const cacheRead = nonNegativeInt(rec.cacheReadTokens);
  const cacheWrite = nonNegativeInt(rec.cacheWriteTokens);
  const cacheWrite1h =
    rec.cacheWrite1hTokens !== null && rec.cacheWrite1hTokens !== undefined
      ? nonNegativeInt(rec.cacheWrite1hTokens)
      : null;
  const reasoning =
    rec.reasoningTokens !== null && rec.reasoningTokens !== undefined
      ? nonNegativeInt(rec.reasoningTokens)
      : null;
  return {
    callKey: rec.callKey,
    tsMs: rec.tsMs,
    runtime: rec.runtime,
    channelId: rec.channelId,
    channelKind: rec.channelKind,
    wireApi: rec.wireApi ?? null,
    endpointHost: rec.endpointHost ?? null,
    rawModel: rec.rawModel,
    canonicalModel: rec.canonicalModel,
    deviceId: rec.deviceId,
    sessionId: rec.sessionId,
    parentSessionId: rec.parentSessionId ?? null,
    projectKey: rec.projectKey,
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheWrite1h,
    reasoning,
    total: input + output + cacheRead + cacheWrite,
    accuracy: rec.accuracy,
    sourceFile: rec.sourceFile ?? null,
    sourceKind: rec.sourceKind,
  };
}

export function deduplicateIncoming(
  records: readonly UsageCallRecord[],
): Map<string, NormalizedCall> {
  const map = new Map<string, NormalizedCall>();
  for (const rec of records) {
    const norm = normalizeCall(rec);
    const prev = map.get(norm.callKey);
    if (!prev) {
      map.set(norm.callKey, norm);
      continue;
    }
    const input = Math.max(prev.input, norm.input);
    const output = Math.max(prev.output, norm.output);
    const cacheRead = Math.max(prev.cacheRead, norm.cacheRead);
    const cacheWrite = Math.max(prev.cacheWrite, norm.cacheWrite);
    map.set(norm.callKey, {
      ...prev,
      rawModel:
        prev.rawModel === 'unknown' && norm.rawModel !== 'unknown' ? norm.rawModel : prev.rawModel,
      canonicalModel:
        prev.canonicalModel === 'unknown' && norm.canonicalModel !== 'unknown'
          ? norm.canonicalModel
          : prev.canonicalModel,
      parentSessionId: prev.parentSessionId ?? norm.parentSessionId,
      projectKey:
        prev.projectKey === 'unknown' && norm.projectKey !== 'unknown'
          ? norm.projectKey
          : prev.projectKey,
      channelId:
        prev.channelId === 'native' && norm.channelId !== 'native'
          ? norm.channelId
          : prev.channelId,
      channelKind:
        prev.channelId === 'native' && norm.channelId !== 'native'
          ? norm.channelKind
          : prev.channelKind,
      wireApi: prev.wireApi ?? norm.wireApi,
      endpointHost: prev.endpointHost ?? norm.endpointHost,
      input,
      output,
      cacheRead,
      cacheWrite,
      cacheWrite1h: maxNullable(prev.cacheWrite1h, norm.cacheWrite1h),
      reasoning: maxNullable(prev.reasoning, norm.reasoning),
      total: input + output + cacheRead + cacheWrite,
    });
  }
  return map;
}
