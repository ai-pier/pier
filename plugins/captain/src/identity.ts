import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost, PluginPrincipal, PluginSubject } from '@ai-pier/core/plugin';
import { CAPTAIN_DEFAULT_OWNER_ID, type CaptainInstance } from './model.ts';
import type { CaptainStore } from './store/contract.ts';

export function resolveOwnerId(host: PierPluginServerHost, request?: unknown): string {
  if (request === undefined) return CAPTAIN_DEFAULT_OWNER_ID;
  if (host.getTrustedCallerSession?.(request)) {
    throw new PierError('forbidden', '受限会话凭据禁止直接访问船长接口。', 403);
  }
  const principal = host.getRequestPrincipal(request);
  const id = principal?.id?.trim();
  if (!id) {
    throw new PierError('forbidden', '缺少已认证用户主体，拒绝访问。', 403);
  }
  return id;
}

export function isAdminPrincipal(principal?: PluginPrincipal): boolean {
  return principal?.role === 'admin';
}

export function captureRecoverableSubject(
  host: PierPluginServerHost,
  request: unknown,
): PluginSubject {
  if (host.getTrustedCallerSession?.(request)) {
    throw new PierError('forbidden', '受限会话凭据禁止捕获用户主体。', 403);
  }
  const captured = host.captureSubject(request);
  if (captured) return captured;
  const principal = host.getRequestPrincipal(request);
  const id = principal?.id?.trim();
  if (principal && id) {
    return {
      id,
      role: principal.role,
    };
  }
  throw new PierError('forbidden', '缺少已认证用户主体，拒绝访问。', 403);
}

export interface ResolvedMcpCaptain {
  captain: CaptainInstance;
  subject: PluginSubject;
  access: 'read' | 'read-write';
}

/**
 * Resolves the calling Captain strictly from trusted daemon-authenticated credentials.
 * Rejects non-captain sessions, retired generations, and read-only credentials on write tools.
 */
export async function resolveTrustedMcpCaptain(params: {
  store: CaptainStore;
  callerSessionId?: string;
  access?: 'read' | 'read-write';
  requireWrite: boolean;
}): Promise<ResolvedMcpCaptain> {
  const { store, callerSessionId, access, requireWrite } = params;
  const sessionId = callerSessionId?.trim();
  if (!sessionId) {
    throw new PierError('forbidden', '仅受信任的船长会话可调用此工具。', 403);
  }

  const effectiveAccess: 'read' | 'read-write' = access === 'read' ? 'read' : 'read-write';
  if (requireWrite && effectiveAccess !== 'read-write') {
    throw new PierError('forbidden', '只读凭据禁止执行船长路由写操作。', 403);
  }

  let captain: CaptainInstance | undefined;
  let generationNum: number | undefined;

  const gen = await store.getGenerationBySessionId(sessionId);
  if (gen) {
    if (gen.state === 'retired' || gen.state === 'failed') {
      throw new PierError('captain_generation_retired', '该船长代际已退休，禁止继续操作。', 409);
    }
    captain = await store.getCaptainById(gen.captainId);
    generationNum = gen.generation;
  } else {
    captain = await store.getCaptainBySessionId(sessionId);
  }

  if (!captain) {
    throw new PierError('forbidden', '当前会话不是有效的船长实例。', 403);
  }
  if (!captain.enabled) {
    throw new PierError('captain_disabled', '该船长实例当前已停用。', 409);
  }
  if (generationNum !== undefined && generationNum !== captain.generation) {
    throw new PierError('captain_generation_retired', '旧代际船长会话禁止继续执行路由。', 409);
  }
  if (captain.scopeCorrupted) {
    throw new PierError(
      'captain_scope_corrupted',
      '船长作用域配置损坏，已收紧权限并暂停路由。',
      409,
    );
  }

  const persistedSubject = await store.getSubject(captain.id);
  const subject: PluginSubject = persistedSubject?.subject ?? {
    id: captain.ownerId,
    role: captain.ownerId === CAPTAIN_DEFAULT_OWNER_ID ? 'admin' : 'user',
  };

  return { captain, subject, access: effectiveAccess };
}
