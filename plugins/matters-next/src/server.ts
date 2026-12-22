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
  parse,
  settingsSchema,
  type Creation,
  type Delegation,
} from './model.ts';
import { MattersStore } from './store.ts';
import { buildCoordinatorColdStartPrompt } from './cold-start.ts';
import { supportsIntake } from './intake.ts';
import { Grouping, type IntakeRecord } from './grouping.ts';
import { DelegationEngine } from './engine.ts';
import { emitDelegation, emitMemoryUpserted } from './events.ts';
import { resolveDispatch } from './dispatch.ts';
import { cleanupWorktree } from './worktree.ts';
import {
  assertLocalCoordinator,
  assertLocalDeviceId,
  authorizeRestrictedRequest,
  forbidden,
  type MattersRoute as Route,
} from './server-auth.ts';
import { readMatterContext, readMatterMemory } from './server-context.ts';
import { registerSessionHooks } from './server-hooks.ts';

const empty = z.strictObject({});
const root = '/matters-next';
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
  const grouping = new Grouping(store, host, (id) => engine.refresh(id));
  // Reconcile the journal before native idle events can flush a pending callback.
  await grouping.recover();
  await engine.recover();
  const { change, supervisor, attach, off } = registerSessionHooks(host, store, grouping, engine);

  host.registerRoutingScopeAuthorizer?.(async (req, scope, scopeId) => {
    if (scope !== 'matter') return undefined;
    const principal = host.getRequestPrincipal(req);
    if (principal && principal.role !== 'admin') return { allowed: false };
    let matter;
    try {
      matter = store.requireMatter(scopeId);
    } catch {
      return { allowed: false };
    }
    const ancestorScopeIds = [...store.ancestors(matter.id)].reverse().map((a) => a.id);
    return { allowed: true, ancestorScopeIds };
  });

  const memory = (id: string) => readMatterMemory(store, id);
  const context = (id: string, query: Record<string, string>, focus?: string) =>
    readMatterContext(store, host, id, query, focus);

  async function bootstrap(input: z.infer<typeof bootstrapSchema>, request: unknown) {
    let coordinatorSessionId = input.coordinatorSessionId;
    const trimmedPrompt = input.prompt?.trim();
    const shouldLaunch = Boolean(trimmedPrompt) || input.launchCoordinator === true;
    if (coordinatorSessionId) {
      const { session } = await host.readSessionConfiguration(coordinatorSessionId);
      assertLocalCoordinator(session);
      if (store.getBinding(coordinatorSessionId))
        throw new PierError('session_assigned', '该会话已归属其他事项。', 409);
    }
    if (shouldLaunch && input.deviceId) {
      await assertLocalDeviceId(host, input.deviceId);
    }
    let targetAgent = input.agent;
    if (shouldLaunch && !targetAgent && !input.deviceId) {
      const uniqueAgents = [...new Set(host.listRuntimeRoots().map((r) => r.agent))];
      targetAgent = uniqueAgents[0];
      if (!targetAgent) {
        const visible = (await host.listSessions()).sessions;
        targetAgent = visible.find((s) => !s.device)?.agent;
      }
    }
    if (shouldLaunch && !targetAgent) {
      throw new PierError('invalid_request', '无法自动推断默认运行时，请指定 agent。', 400);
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
    if (memory) emitMemoryUpserted(host, matter.id);
    if (!shouldLaunch) return { matter, memory, binding, coordinatorSessionId };
    const effectivePrompt = trimmedPrompt
      ? trimmedPrompt
      : buildCoordinatorColdStartPrompt({
          title: matter.title,
          summary: matter.summary || undefined,
          cwd: input.cwd,
          locale: input.locale,
        });
    const requestId = input.requestId ?? randomUUID();
    const creation: Creation = { matterId: matter.id, role: 'coordinator' };
    let receipt: Receipt;
    try {
      const caps = await host.creationCapabilities(targetAgent!, input.deviceId);
      receipt = await host.createSession({
        requestId,
        agent: targetAgent!,
        cwd: input.cwd!,
        deviceId: input.deviceId,
        text: collaborationPrompt(effectivePrompt, creation),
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
    if (input.childRole === 'coordinator' && input.deviceId) {
      await assertLocalDeviceId(host, input.deviceId);
    }
    const settings = store.settings();
    const restrictedMcp = !!host.getTrustedCallerSession?.(request);
    const ancestorScopeIds = [...store.ancestors(matterId)].reverse().map((a) => a.id);
    const { worktree, ...target } = await resolveDispatch(
      host,
      input,
      settings,
      lead,
      worktreeBase,
      { request, ancestorScopeIds },
    );
    if (restrictedMcp && !supportsIntake(target.agent))
      throw new PierError('pier_mcp_unavailable', '受限派发需要本机 Codex 或 Agy CLI。', 409);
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
        restrictedMcp,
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
      isMixedRuntime: target.agent !== lead.session.agent,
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

  async function intakeResult(record: IntakeRecord) {
    if (record.createdDelegationId) await engine.refresh(record.createdDelegationId);
    return {
      sessionId: record.sessionId,
      pending: !record.sessionId,
      decision: record.decision,
      matterId: record.targetMatterId,
      delegationId: record.createdDelegationId,
      binding: record.sessionId ? store.getBinding(record.sessionId) : undefined,
    };
  }

  const rolePath = root + '/sessions/:id/role';
  host.registerRoutes(registerRoutes, { allowRequestAs: [{ method: 'GET', path: rolePath }] });
  function registerRoutes(raw: unknown) {
    const api = raw as FastifyInstance;
    api.addHook('preHandler', async (req) => authorizeRestrictedRequest(store, host, root, req));
    api.addHook('onSend', async (req, res, payload) => {
      if (req.method !== 'GET' && res.statusCode < 400) change();
      return payload;
    });
    api.get(root + '/workspace', async () => ({
      matters: store.listMatters(),
      bindings: store.bindings(),
      delegations: store.listDelegations(),
      intakes: grouping.workspaceIntakes(),
    }));
    api.get<Route>(root + '/context', async (req) => {
      const self = host.getTrustedCallerSession?.(req)?.sessionId ?? forbidden();
      return context(store.requireBinding(self).matterId, req.query, self);
    });
    api.get(root + '/intake/candidates', async (req) => {
      parse(empty, req.query);
      return grouping.candidates(host.getTrustedCallerSession?.(req)?.requestId ?? forbidden());
    });
    api.post(root + '/intake/route', async (req) => {
      const caller = host.getTrustedCallerSession?.(req) ?? forbidden();
      return intakeResult(await grouping.route(caller.requestId, req.body));
    });
    const intakePath = root + '/sessions/:id/intake/';
    api.post<Route>(intakePath + 'apply', async ({ params, body }) =>
      intakeResult(await grouping.apply(params.id, body)),
    );
    api.post<Route>(intakePath + 'dismiss', async ({ params }) => {
      await grouping.dismiss(params.id);
      return { dismissed: true };
    });
    api.post<Route>(intakePath + 'undo', async ({ params }) => {
      grouping.undo(params.id);
      return { undone: true };
    });
    const roots = root + '/matters/:id/roots';
    api.get<Route>(roots, async ({ params }) => ({ roots: store.roots(params.id) }));
    api.post<Route>(roots, async ({ params, body }) => {
      const { path } = parse(z.strictObject({ path: z.string().min(1).max(4096) }), body);
      return { roots: grouping.addRoot(params.id, path) };
    });
    api.delete<Route>(roots, async ({ params, body }) => {
      const { rootKey } = parse(z.strictObject({ rootKey: z.string().min(1).max(4096) }), body);
      return { roots: store.removeRoot(params.id, rootKey) };
    });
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
    api.put<Route>(root + '/matters/:id/memory/:key', async ({ params, body }) => {
      const memory = store.upsertMemory(
        params.id,
        parse(memoryKeySchema, params.key),
        parse(memorySchema, body),
      );
      emitMemoryUpserted(host, memory.matterId);
      return { memory };
    });
    api.delete<Route>(root + '/matters/:id/memory/:key', async ({ params }) => ({
      deleted: store.deleteMemory(params.id, parse(memoryKeySchema, params.key)),
    }));
    api.get<Route>(root + '/sessions/:id/context', async ({ params, query }) =>
      context(store.requireBinding(params.id).matterId, query, params.id),
    );
    api.get<Route>(rolePath, async ({ params }) => {
      const binding = store.getBinding(params.id);
      if (!binding) return { role: 'standalone' };
      const delegated = Boolean(store.forChild(params.id));
      return {
        role: binding.role === 'coordinator' ? 'coordinator' : 'member',
        ...(delegated && { delegated: true }),
      };
    });
    api.post<Route>(root + '/sessions/:id/assign', async ({ params, body }) => {
      const input = parse(assignSchema, body);
      const { session } = await host.readSessionConfiguration(params.id);
      if (input.role === 'coordinator') assertLocalCoordinator(session);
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
      const lead = await supervisor(input.matterId, input.supervisorSessionId);
      const { session } = await host.readSessionConfiguration(input.childSessionId);
      const d = store.createDelegation(input, { cwd: session.cwd, deviceId: session.device?.id });
      emitDelegation(host, d, {
        type: 'delegation.dispatched',
        agent: session.agent,
        provider: session.provider,
        isMixedRuntime: session.agent !== lead.session.agent,
      });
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
  }
  return {
    close() {
      for (const unsubscribe of off) unsubscribe();
      grouping.close();
      engine.close();
      store.close();
    },
  };
}
