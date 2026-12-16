import { randomUUID } from 'node:crypto';
import { sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PierError, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  assignSchema,
  bootstrapSchema,
  cleanupSchema,
  createDelegationSchema,
  createMatterSchema,
  dispatchSchema,
  escalateSchema,
  memoryKeySchema,
  memorySchema,
  noteSchema,
  reviewSchema,
  updateMatterSchema,
} from './schemas.ts';
import {
  collaborationPrompt,
  creationSchema,
  parse,
  settingsSchema,
  type Creation,
  type Delegation,
  type DispatchMode,
} from './model.ts';
import { MattersStore } from './store.ts';
import { DelegationEngine } from './engine.ts';
import { resolveDispatch } from './dispatch.ts';
import { cleanupWorktree, type WorktreeInfo } from './worktree.ts';

type Route = { Params: { id: string; key: string }; Querystring: Record<string, string> };
const empty = z.strictObject({});
const root = '/matters-next';
function creation(data?: Record<string, unknown>) {
  return parse(creationSchema.optional(), data?.['matters-next']);
}
function sessionId(receipt: Receipt) {
  if (!receipt.sessionId)
    throw new PierError('delivery_unknown', '未取得公开会话 ID，请核对创建操作。', 409);
  return receipt.sessionId;
}

export async function registerMattersServer(
  host: PierPluginServerHost,
  options: { worktreeBase?: string },
) {
  const worktreeBase = parse(
    z.string().trim().min(1).optional(),
    options.worktreeBase ?? host.options.worktreeBase,
  );
  const store = new MattersStore(host.stateDir);
  const engine = new DelegationEngine(store, host);
  // Reconcile the journal before native idle events can flush a pending callback.
  await engine.recover();
  const change = () => host.notifyWorkspaceChange();
  async function supervisor(matterId: string, id: string) {
    store.requireSupervisor(matterId, id);
    const lead = await host.readSessionConfiguration(id);
    if (
      lead.session.id !== id ||
      lead.session.pierMcp === 'read' ||
      lead.session.device?.online === false
    )
      throw new PierError('invalid_supervisor', '主控不可用或仅有只读权限。', 409);
    return lead;
  }
  function attach(
    id: string,
    context: Creation,
    requestId: string,
    target: { cwd: string; deviceId?: string; mode?: DispatchMode; worktree?: WorktreeInfo },
  ) {
    const { matterId, goal, supervisorSessionId } = context;
    return store.transaction(() => {
      const prior = store.getBinding(id);
      if (prior) {
        if (prior.introducedRequestId !== requestId || prior.matterId !== matterId)
          throw new PierError('session_assigned', '该会话已绑定。', 409);
        return { binding: prior, delegation: store.forChild(id) };
      }
      const binding = store.assign(
        id,
        { ...context, contextMode: supervisorSessionId ? 'collaborate' : context.contextMode },
        requestId,
      );
      const indexed = goal
        ? store.note(
            id,
            { summary: goal.slice(0, 500), indexedBy: 'creation' },
            new Date().toISOString(),
          )
        : binding;
      const delegation =
        supervisorSessionId && goal
          ? store.createDelegation(
              {
                matterId,
                supervisorSessionId,
                childSessionId: id,
                goal,
                acceptanceCriteria: context.acceptanceCriteria,
                maxAutoRounds: context.maxAutoRounds,
              },
              target,
            )
          : undefined;
      return { binding: indexed, delegation };
    });
  }
  host.registerCreatePromptContributor(async ({ pluginData, text, request }) => {
    const context = creation(pluginData);
    if (!context) return text;
    if (host.getRequestPrincipal(request)?.role === 'user')
      throw new PierError('forbidden', '仅管理员可创建事项会话。', 403);
    store.requireMatter(context.matterId);
    if (context.supervisorSessionId)
      await supervisor(context.matterId, context.supervisorSessionId);
    return collaborationPrompt(text, context);
  });
  host.registerSendPromptContributor(({ sessionId, text, requestId }) => {
    const b = store.getBinding(sessionId);
    if (
      !b ||
      b.contextMode !== 'collaborate' ||
      (b.introducedRequestId && b.introducedRequestId !== requestId) ||
      store.requireMatter(b.matterId).status !== 'active'
    )
      return { text };
    const d = store.forChild(sessionId);
    return {
      text: collaborationPrompt(text, {
        ...b,
        supervisorSessionId: d?.supervisorSessionId,
        goal: d?.goal,
      }),
      onDelivered() {
        store.markIntroduced(b, requestId);
      },
    };
  });
  const off = [
    host.onSessionCreated(async (info) => {
      const context = creation(info.pluginData);
      if (!context) return;
      const { delegation } = attach(info.sessionId, context, info.requestId, info);
      change();
      if (delegation) await engine.refresh(delegation.id);
    }),
    host.onHumanSendLifecycle((event) => engine.handleHumanSend(event)),
    host.onEvent((event) => engine.handleEvent(event)),
  ];
  host.registerAttentionProvider(({ sessionIds, principal }) =>
    principal?.role === 'user'
      ? []
      : store
          .listDelegations(true)
          .filter(
            (d) =>
              (d.status === 'needs-human' || d.status === 'waiting-approval') &&
              (!sessionIds || sessionIds.includes(d.childSessionId)),
          )
          .map((d) => ({
            id: 'plugin:matters-next:' + d.id,
            source: 'matters-next',
            reason: d.status,
            severity: 'urgent',
            title: d.goal,
            summary: d.escalation?.reason,
            sessionId: d.childSessionId,
            resourceId: d.id,
            parentResourceId: d.matterId,
            at: d.updatedAt,
            dismissible: false,
          })),
  );

  function memory(id: string) {
    return {
      matterId: id,
      own: store.memory(id),
      ancestors: store
        .ancestors(id)
        .map((m) => ({ matterId: m.id, matterTitle: m.title, entries: store.memory(m.id) })),
    };
  }
  async function context(id: string, query: Record<string, string>, focus?: string) {
    const matter = store.requireMatter(id);
    const all = store.listMatters();
    const ids = new Set([id]);
    if (query.includeDescendants === 'true')
      for (const parent of ids) for (const m of all) if (m.parentId === parent) ids.add(m.id);
    const live = new Map((await host.listSessions()).sessions.map((s) => [s.id, s]));
    const members = store
      .bindings()
      .filter((b) => ids.has(b.matterId))
      .map((b) => {
        const s = live.get(b.sessionId);
        const indexStatus = !b.summary
          ? 'unindexed'
          : s && s.updatedAt > (b.indexedSessionUpdatedAt ?? '')
            ? 'stale'
            : 'fresh';
        return {
          ...b,
          title: s?.title ?? b.sessionId,
          cwd: s?.cwd,
          activity: s?.activity,
          agent: s?.agent,
          deviceId: s?.device?.id,
          indexStatus,
        };
      });
    const q = query.query?.toLowerCase();
    const selected = members.filter(
      (m) =>
        (query.onlyActive !== 'true' || m.workState === 'active') &&
        (!q ||
          [m.title, m.sessionId, m.summary, m.cwd, ...(m.tags ?? [])].some((v) =>
            v?.toLowerCase().includes(q),
          )),
    );
    return {
      matter,
      ancestors: store.ancestors(id),
      children: all.filter((m) => m.parentId === id),
      memory: memory(id),
      members: selected,
      rosterSummary: {
        total: members.length,
        returned: selected.length,
        active: members.filter((m) => m.workState === 'active').length,
      },
      session: focus ? store.requireBinding(focus) : undefined,
      delegations: store.listDelegations().filter((d) => ids.has(d.matterId)),
    };
  }

  async function bootstrap(input: z.infer<typeof bootstrapSchema>, request: unknown) {
    let coordinatorSessionId = input.coordinatorSessionId;
    if (coordinatorSessionId) {
      await host.readSessionConfiguration(coordinatorSessionId);
      if (store.getBinding(coordinatorSessionId))
        throw new PierError('session_assigned', '该会话已归属其他事项。', 409);
    }
    const { matter, memory, binding } = store.transaction(() => {
      const matter = store.createMatter(input);
      const seed = input.initialMemory;
      const memory =
        seed &&
        store.upsertMemory(matter.id, seed.key ?? 'context', {
          ...seed,
          title: seed.title ?? matter.title,
        });
      const binding = coordinatorSessionId
        ? store.assign(coordinatorSessionId, { matterId: matter.id, role: 'coordinator' })
        : undefined;
      return { matter, memory, binding };
    });
    if (!input.prompt) return { matter, memory, binding, coordinatorSessionId };
    const requestId = input.requestId ?? randomUUID();
    const creation: Creation = { matterId: matter.id, role: 'coordinator' };
    let receipt: Receipt;
    try {
      const caps = await host.creationCapabilities(input.agent!, input.deviceId);
      receipt = await host.createSession({
        requestId,
        agent: input.agent!,
        cwd: input.cwd!,
        deviceId: input.deviceId,
        text: collaborationPrompt(input.prompt, creation),
        settings: input.settings,
        pierMcp: input.pierMcp ?? (caps.pierMcp ? 'read-write' : undefined),
        request,
      });
    } catch (error) {
      if (
        error instanceof PierError &&
        !['delivery_unknown', 'plugin_binding_failed'].includes(error.code)
      )
        store.deleteMatter(matter.id);
      throw error;
    }
    coordinatorSessionId = sessionId(receipt);
    return {
      matter,
      memory,
      receipt,
      coordinatorSessionId,
      binding: store.assign(coordinatorSessionId, creation, requestId),
    };
  }

  async function dispatch(input: z.infer<typeof dispatchSchema>, request: unknown) {
    const { matterId, supervisorSessionId, mode = 'work' } = input;
    const lead = await supervisor(matterId, supervisorSessionId);
    const { worktree, ...target } = await resolveDispatch(
      host,
      input,
      store.settings(),
      lead,
      worktreeBase,
    );
    const collisionWarning =
      input.worktree === 'none' &&
      store
        .listDelegations(true)
        .some(
          (d) =>
            d.dispatchMode === 'work' && d.cwd === target.cwd && d.deviceId === target.deviceId,
        )
        ? '该目录已有开放的执行任务，请确认修改范围。'
        : undefined;
    const requestId = input.requestId ?? randomUUID();
    const context: Creation = {
      ...input,
      role: input.childRole ?? 'member',
      contextMode: 'collaborate',
    };
    let receipt: Receipt;
    try {
      receipt = await host.createSession({
        ...target,
        request,
        requestId,
        text: collaborationPrompt(input.prompt ?? input.text ?? input.goal, context, mode),
      });
      sessionId(receipt);
    } catch (error) {
      if (
        worktree.managed &&
        error instanceof PierError &&
        !['delivery_unknown', 'plugin_binding_failed'].includes(error.code)
      )
        cleanupWorktree(worktree, { cancel: true });
      throw error;
    }
    const { binding, delegation } = attach(sessionId(receipt), context, requestId, {
      ...target,
      mode,
      worktree,
    });
    if (delegation) await engine.refresh(delegation.id);
    return {
      binding,
      delegation: delegation && store.requireDelegation(delegation.id),
      receipt,
      worktree,
      collisionWarning,
    };
  }

  function cleanup(d: Delegation, cancel: boolean, targetBranch?: string) {
    if (!['cancelled', 'completed'].includes(d.status))
      throw new PierError('delegation_open', '请先结束托管再清理副本。', 409);
    if (
      d.worktreePath &&
      store
        .listDelegations(true)
        .some(
          (other) =>
            !other.deviceId &&
            (other.cwd === d.worktreePath || other.cwd.startsWith(d.worktreePath + sep)),
        )
    ) {
      if (cancel) return { delegation: d, worktreePreserved: true };
      throw new PierError('worktree_in_use', '仍有其他托管正在使用副本。', 409);
    }
    const removed = cleanupWorktree(
      {
        managed: d.worktreeManaged,
        path: d.worktreePath,
        branch: d.worktreeBranch,
        repoRoot: d.worktreeRepoRoot,
        baseCommit: d.worktreeBaseCommit,
        baseBranch: d.worktreeBaseBranch,
      },
      { cancel, targetBranch },
    );
    if (removed) {
      d.worktreeManaged = false;
      store.save(d);
    }
    return { delegation: d, worktreePreserved: !removed };
  }

  host.registerRoutes((raw) => {
    const api = raw as FastifyInstance;
    api.addHook('onSend', async (req, res, payload) => {
      if (req.method !== 'GET' && res.statusCode < 400) change();
      return payload;
    });
    api.get(root + '/workspace', async () => ({
      matters: store.listMatters(),
      bindings: store.bindings(),
      delegations: store.listDelegations(),
    }));
    api.get(root + '/settings', async () => store.settings());
    api.patch(root + '/settings', async (req) =>
      store.settings(parse(settingsSchema.partial(), req.body)),
    );
    api.get<Route>(root + '/matters', async ({ query }) => ({
      matters: store
        .listMatters()
        .filter(
          (m) =>
            (query.includeArchived === 'true' || m.status === 'active') &&
            (!query.parentId || m.parentId === (query.parentId === 'root' ? null : query.parentId)),
        ),
    }));
    api.post(root + '/matters', async (req) => ({
      matter: store.createMatter(parse(createMatterSchema, req.body)),
    }));
    api.post(root + '/bootstrap', async (req) => bootstrap(parse(bootstrapSchema, req.body), req));
    api.get<Route>(root + '/matters/:id', async ({ params }) => ({
      matter: store.requireMatter(params.id),
    }));
    api.patch<Route>(root + '/matters/:id', async ({ params, body }) => ({
      matter: store.updateMatter(params.id, parse(updateMatterSchema, body)),
    }));
    api.delete<Route>(root + '/matters/:id', async ({ params }) => {
      store.deleteMatter(params.id);
      return { deleted: true };
    });
    api.get<Route>(root + '/matters/:id/context', async ({ params, query }) =>
      context(params.id, query),
    );
    api.get<Route>(root + '/matters/:id/memory', async ({ params }) => memory(params.id));
    api.put<Route>(root + '/matters/:id/memory/:key', async ({ params, body }) => ({
      memory: store.upsertMemory(
        params.id,
        parse(memoryKeySchema, params.key),
        parse(memorySchema, body),
      ),
    }));
    api.delete<Route>(root + '/matters/:id/memory/:key', async ({ params }) => ({
      deleted: store.deleteMemory(params.id, parse(memoryKeySchema, params.key)),
    }));
    api.get<Route>(root + '/sessions/:id/context', async ({ params, query }) =>
      context(store.requireBinding(params.id).matterId, query, params.id),
    );
    api.post<Route>(root + '/sessions/:id/assign', async ({ params, body }) => {
      const input = parse(assignSchema, body);
      await host.readSessionConfiguration(params.id);
      return { binding: store.assign(params.id, input) };
    });
    api.delete<Route>(root + '/sessions/:id/assign', async ({ params }) => {
      store.unassign(params.id);
      return { deleted: true };
    });
    api.patch<Route>(root + '/sessions/:id/note', async ({ params, body }) => {
      const input = parse(noteSchema, body);
      const { session } = await host.readSessionConfiguration(params.id);
      return { binding: store.note(params.id, input, session.updatedAt) };
    });
    api.post(root + '/dispatch', async (req) => dispatch(parse(dispatchSchema, req.body), req));
    api.get<Route>(root + '/delegations', async ({ query }) => ({
      delegations: store
        .listDelegations(query.onlyOpen === 'true')
        .filter(
          (d) =>
            (!query.matterId || query.matterId === d.matterId) &&
            (!query.status || d.status === query.status) &&
            (!query.childSessionId || query.childSessionId === d.childSessionId) &&
            (!query.supervisorSessionId || query.supervisorSessionId === d.supervisorSessionId),
        ),
    }));
    api.post(root + '/delegations', async (req) => {
      const input = parse(createDelegationSchema, req.body);
      await supervisor(input.matterId, input.supervisorSessionId);
      const { session } = await host.readSessionConfiguration(input.childSessionId);
      const d = store.createDelegation(input, { cwd: session.cwd, deviceId: session.device?.id });
      await engine.refresh(d.id);
      return { delegation: store.requireDelegation(d.id) };
    });
    const path = root + '/delegations/:id';
    api.get<Route>(path, async ({ params: { id } }) => ({
      delegation: store.requireDelegation(id),
      reviews: store.reviews(id),
    }));
    api.post<Route>(path + '/review', async ({ params: { id }, body }) => ({
      delegation: await engine.reviewDelegation(id, parse(reviewSchema, body)),
      reviews: store.reviews(id),
    }));
    api.post<Route>(path + '/escalate', async ({ params, body }) => ({
      delegation: engine.change(params.id, 'escalate', parse(escalateSchema, body)),
    }));
    for (const action of ['takeover', 'resume', 'cancel'] as const) {
      api.post<Route>(path + '/' + action, async ({ params: { id }, body }) => {
        parse(empty, body ?? {});
        const d = store.transaction(() => engine.change(id, action));
        if (action === 'cancel' && d.worktreeManaged) return cleanup(d, true);
        if (action === 'resume') await engine.refresh(id);
        return { delegation: store.requireDelegation(id) };
      });
    }
    api.post<Route>(path + '/worktree/cleanup', async ({ params, body }) =>
      cleanup(
        store.requireDelegation(params.id),
        false,
        parse(cleanupSchema, body ?? {}).targetBranch,
      ),
    );
  });
  return {
    close() {
      for (const unsubscribe of off) unsubscribe();
      engine.close();
      store.close();
    },
  };
}
