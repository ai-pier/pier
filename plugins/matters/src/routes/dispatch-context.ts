import { PierError, type Session } from '@ai-pier/core';
import {
  prependDispatchContextPreamble,
  resolveEffectiveContextPack,
  type DispatchContextRefs,
  type ResolvedMemoryRef,
  type ResolvedSessionRef,
} from '../context-pack.ts';
import type { Matter } from '../model.ts';
import type { MatterRouteContext } from './context.ts';

export async function applyDispatchContextPreamble(
  ctx: Pick<
    MatterRouteContext,
    'host' | 'store' | 'canAccessMatter' | 'buildEffectiveMemoryForRequest'
  >,
  req: unknown,
  input: {
    matter: Matter;
    ancestors: readonly Matter[];
    role: string;
    text: string;
    useContextPack?: boolean;
    contextRefs?: DispatchContextRefs;
    targetHasMcp?: boolean;
  },
): Promise<string> {
  const { host, store, canAccessMatter, buildEffectiveMemoryForRequest } = ctx;
  const { matter, ancestors, role, text, useContextPack = true, contextRefs, targetHasMcp } = input;
  const principal = host.getRequestPrincipal(req);

  let pack;
  if (useContextPack) {
    const readableAncestors: Matter[] = [];
    for (const ancestor of ancestors) {
      if (
        !principal ||
        principal.role === 'admin' ||
        (await canAccessMatter(req, 'read', ancestor))
      ) {
        readableAncestors.push(ancestor);
      }
    }
    pack = resolveEffectiveContextPack(matter, readableAncestors, role);
  }

  const memoryRefs: ResolvedMemoryRef[] = [];
  if (contextRefs?.memoryKeys?.length) {
    const uniqueKeys = [...new Set(contextRefs.memoryKeys.map((k) => k.trim().toLowerCase()))];
    const effective = await buildEffectiveMemoryForRequest(matter.id, req);
    const byKey = new Map<string, ResolvedMemoryRef>();
    for (const entry of effective.own) {
      byKey.set(entry.key, {
        key: entry.key,
        title: entry.title,
        content: entry.content,
        inherited: false,
      });
    }
    for (const group of [...effective.ancestors].reverse()) {
      for (const entry of group.entries) {
        if (!byKey.has(entry.key)) {
          byKey.set(entry.key, {
            key: entry.key,
            title: entry.title,
            content: entry.content,
            inherited: true,
          });
        }
      }
    }
    for (const key of uniqueKeys) {
      const found = byKey.get(key);
      if (!found) {
        throw new PierError('memory_not_found', `未找到当前事项可访问的共享记忆键：${key}`, 404);
      }
      memoryRefs.push(found);
    }
  }

  const sessionRefs: ResolvedSessionRef[] = [];
  if (contextRefs?.sessionIds?.length) {
    const uniqueSessionIds = [...new Set(contextRefs.sessionIds.map((id) => id.trim()))];
    let sessionsById = new Map<string, Session>();
    try {
      const catalog = await host.listSessions();
      sessionsById = new Map(catalog.sessions.map((s) => [s.id, s]));
    } catch (error) {
      host.log('warn', 'pier.matters.dispatch_context_catalog_unavailable', {
        matterId: matter.id,
        code: error instanceof PierError ? error.code : 'catalog_failed',
      });
    }
    const matterDelegations = await store.listDelegations({ matterId: matter.id });
    for (const refSessionId of uniqueSessionIds) {
      const binding = await store.getBinding(refSessionId);
      if (!binding || binding.matterId !== matter.id) {
        throw new PierError(
          'context_ref_forbidden',
          '只能引用当前事项内已归属的会话作为只读上下文。',
          403,
        );
      }
      if (principal?.role === 'user') {
        const allowed = await host.authorizeSession(req, 'read', refSessionId);
        if (!allowed) {
          throw new PierError('context_ref_forbidden', '无权读取所引用的会话上下文。', 403);
        }
      }
      const related = matterDelegations.filter((d) => d.childSessionId === refSessionId);
      const delegation =
        related.find((d) => d.status !== 'completed' && d.status !== 'cancelled') ?? related[0];
      sessionRefs.push({
        sessionId: refSessionId,
        title: sessionsById.get(refSessionId)?.title,
        workState: binding.workState,
        summary: binding.summary,
        lastDigest: binding.lastDigest,
        receipt: binding.receipt ?? delegation?.receipt,
        delegationGoal: delegation?.goal,
        delegationStatus: delegation?.status,
      });
    }
  }

  return prependDispatchContextPreamble(text, {
    pack,
    memoryRefs,
    sessionRefs,
    ...(targetHasMcp !== undefined && { targetHasMcp }),
  });
}
