import type { Adapter } from './adapter.ts';
import { agentIdPattern } from './agent-id.ts';
import { PierError } from './error.ts';
import { nativeIdPattern, type Agent, type NativeSession, type Session } from './index.ts';
import type { ServiceOwnership } from './session-ownership-service.ts';

export type SessionResolveSyncMode = 'incremental' | 'catalog_pump' | 'offline';

export interface ResolveSessionInput {
  agent: Agent;
  nativeId?: string;
  hint?: Readonly<Record<string, string>>;
  syncToHub?: boolean;
}

export interface ResolveSessionResult {
  sessionId: string;
  federatedSessionId: string;
  nativeId: string;
  deviceId: string;
  session: Session;
  synced: boolean;
  syncMode: SessionResolveSyncMode;
}

export interface ResolveNativeSessionParams {
  agent: Agent;
  nativeId?: string;
  hint?: Readonly<Record<string, string>>;
}

export interface ResolveSessionBindingsContext {
  readonly bindings: ReadonlyMap<string, Adapter>;
  readonly visible: (session: Pick<NativeSession, 'cwd'>) => boolean;
  readonly ownership: ServiceOwnership;
  readonly summary: (id: string, adapter: Adapter, session: NativeSession) => Session;
  readonly onVisibleResolved: (id: string, cwd: string, agent: Agent) => void;
  readonly onVisibilityExcluded: (id: string) => void;
}

function isNotFoundLookupError(error: unknown): boolean {
  return (
    error instanceof PierError &&
    (error.status === 404 || error.code === 'session_not_found' || error.code === 'not_found')
  );
}

function validateHint(hint: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const entries = Object.entries(hint);
  if (entries.length === 0 || entries.length > 16) {
    throw new PierError('invalid_request', 'hint 必须包含 1 至 16 个键值。', 400);
  }
  const normalized: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      key.length > 512 ||
      typeof value !== 'string' ||
      value.length > 512
    ) {
      throw new PierError('invalid_request', 'hint 键值格式无效或超出长度限制。', 400);
    }
    normalized[key] = value;
  }
  return normalized;
}

/**
 * Resolve a single native session directly by `(agent, nativeId)` or via the
 * adapter's `resolveNativeSession(hint)` hook without scanning `adapter.list()`.
 */
export async function resolveNativeSessionFromBindings(
  input: ResolveNativeSessionParams,
  ctx: ResolveSessionBindingsContext,
): Promise<Session> {
  if (!agentIdPattern.test(input.agent)) {
    throw new PierError('invalid_request', '无效的运行时标识。', 400);
  }
  const hasNativeId = input.nativeId !== undefined;
  const hasHint = input.hint !== undefined && Object.keys(input.hint).length > 0;
  if (!hasNativeId && !hasHint) {
    throw new PierError('invalid_request', '必须提供 nativeId 或非空 hint 之一。', 400);
  }

  const matching = [...ctx.bindings.entries()].filter(
    ([, adapter]) => adapter.agent === input.agent,
  );
  if (matching.length === 0) {
    throw new PierError('session_not_found', '当前来源或授权范围中没有这段会话', 404);
  }

  if (hasNativeId) {
    const nativeId = input.nativeId!;
    if (!nativeIdPattern.test(nativeId)) {
      throw new PierError('invalid_request', '无效的原生会话标识。', 400);
    }
    for (const [sourcePrefix, adapter] of matching) {
      let native: NativeSession;
      try {
        native = await adapter.lookup(nativeId);
      } catch (error) {
        if (isNotFoundLookupError(error)) continue;
        throw error;
      }
      if (native.nativeId !== nativeId) {
        throw new PierError('source_identity_mismatch', '原生会话身份不一致', 502);
      }
      const id = sourcePrefix + '.' + native.nativeId;
      if (!ctx.visible(native)) {
        ctx.onVisibilityExcluded(id);
        continue;
      }
      await ctx.ownership.authorize(id, adapter, native, false);
      ctx.onVisibleResolved(id, native.cwd, adapter.agent);
      return ctx.summary(id, adapter, native);
    }
    throw new PierError('session_not_found', '当前来源或授权范围中没有这段会话', 404);
  }

  const hint = validateHint(input.hint!);
  const resolvers = matching.filter(
    ([, adapter]) => typeof adapter.resolveNativeSession === 'function',
  );
  if (resolvers.length === 0) {
    throw new PierError('resolve_unsupported', '当前运行时不支持按提示解析原生会话。', 409);
  }

  for (const [sourcePrefix, adapter] of resolvers) {
    const native = await adapter.resolveNativeSession!(hint);
    if (!native) continue;
    if (!nativeIdPattern.test(native.nativeId)) {
      throw new PierError('invalid_native_id', '来源返回了无效会话身份', 502);
    }
    const id = sourcePrefix + '.' + native.nativeId;
    if (!ctx.visible(native)) {
      ctx.onVisibilityExcluded(id);
      continue;
    }
    await ctx.ownership.authorize(id, adapter, native, false);
    ctx.onVisibleResolved(id, native.cwd, adapter.agent);
    return ctx.summary(id, adapter, native);
  }
  throw new PierError('session_not_found', '未找到匹配的原生会话。', 404);
}
