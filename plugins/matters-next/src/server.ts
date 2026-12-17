import { randomUUID } from 'node:crypto';
import { sep } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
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
import { intakePrompt, supportsIntake } from './intake.ts';
import { Grouping, type IntakeRecord } from './grouping.ts';
import { DelegationEngine } from './engine.ts';
import { resolveDispatch } from './dispatch.ts';
import { cleanupWorktree, type WorktreeInfo } from './worktree.ts';

type Route = { Params: { id: string; key: string }; Querystring: Record<string, string> };
const empty = z.strictObject({});
const root = '/matters-next';
const intakeMode = z.strictObject({ mode: z.enum(['auto', 'standalone', 'organize']) });
function creation(data?: Record<string, unknown>) {
  const input = data?.['matters-next'];
  if (intakeMode.safeParse(input).success) return;
  return parse(creationSchema.optional(), input);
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
  const grouping = new Grouping(store, host);
  const engine = new DelegationEngine(store, host);
  // Reconcile the journal before native idle events can flush a pending callback.
  await grouping.recover();
  await engine.recover();
  const change = () => host.notifyWorkspaceChange();
  function assertLocalCoordinator(session: { device?: { id: string; online?: boolean } }) {
    if (session.device) {
      throw new PierError(
        'invalid_supervisor',
        '暂不支持将远端设备会话设为事项主控，请使用本机会话担任主控（远端会话仍可作为执行子会话）。',
        409,
      );
    }
  }
  async function assertLocalDeviceId(deviceId?: string) {
    if (!deviceId) return;
    const local = (await host.listDevices()).find((device) => device.local)?.id;
    if (deviceId !== local) {
      throw new PierError(
        'invalid_supervisor',
        '暂不支持在远端设备上创建事项主控，请使用本机会话担任主控（远端会话仍可作为执行子会话）。',
        409,
      );
    }
  }
  async function supervisor(matterId: string, id: string) {
    store.requireSupervisor(matterId, id);
    const lead = await host.readSessionConfiguration(id);
    if (lead.session.id !== id || lead.session.pierMcp === 'read' || lead.session.device)
      throw new PierError('invalid_supervisor', '主控须为本机可写会话。', 409);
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
  host.registerSessionCreationHook?.(({ requestId, agent, cwd, text, pluginData }) => {
    const mode = intakeMode.safeParse(pluginData?.['matters-next']);
    if (mode.data?.mode === 'auto' && supportsIntake(agent) && grouping.start(requestId, cwd))
      return { text: text + intakePrompt, restrictedMcp: true };
  });
  host.registerCreatePromptContributor(async ({ pluginData, text, request }) => {
    const context = creation(pluginData);
    if (!context) return text;
    if (host.getRequestPrincipal(request)?.role === 'user')
      throw new PierError('forbidden', '仅管理员可创建事项会话。', 403);
    store.requireMatter(context.matterId);
    if (context.role === 'coordinator') {
      const reqDeviceId = (request as { body?: { deviceId?: unknown } } | undefined)?.body
        ?.deviceId;
      if (typeof reqDeviceId === 'string') await assertLocalDeviceId(reqDeviceId);
    }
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
      if (!context) {
        if (host.readCreatedSessionId?.(info.requestId) !== info.sessionId) return;
        const intake = await grouping.created(info.requestId, info.sessionId);
        if (intake) {
          change();
          if (intake.createdDelegationId) await engine.refresh(intake.createdDelegationId);
        }
        return;
      }
      const { delegation } = attach(info.sessionId, context, info.requestId, info);
      change();
      if (delegation) await engine.refresh(delegation.id);
    }),
    host.onHumanSendLifecycle((event) => {
      if (event.phase === 'dispatching') grouping.humanSend(event.sessionId);
      engine.handleHumanSend(event);
    }),
    host.onEvent((event) => {
      grouping.handleEvent(event);
      engine.handleEvent(event);
    }),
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
      const { session } = await host.readSessionConfiguration(coordinatorSessionId);
      assertLocalCoordinator(session);
      if (store.getBinding(coordinatorSessionId))
        throw new PierError('session_assigned', '该会话已归属其他事项。', 409);
    }
    if (input.prompt && input.deviceId) {
      await assertLocalDeviceId(input.deviceId);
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
    if (input.childRole === 'coordinator' && input.deviceId) {
      await assertLocalDeviceId(input.deviceId);
    }
    const settings = store.settings();
    const restrictedMcp = !!host.getTrustedCallerSession?.(request);
    const agent = input.agent ?? settings.dispatchProfiles[mode]?.agent ?? lead.session.agent;
    if (restrictedMcp && !supportsIntake(agent))
      throw new PierError('pier_mcp_unavailable', '受限派发需要本机 Codex 或 Agy CLI。', 409);
    const { worktree, ...target } = await resolveDispatch(
      host,
      input,
      settings,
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

  function forbidden(): never {
    throw new PierError('forbidden', '无权以该身份执行此操作。', 403);
  }

  // Use the matched Fastify route, never the raw URL or a model-supplied identity.
  function authorize(req: FastifyRequest) {
    const caller = host.getTrustedCallerSession?.(req);
    if (!caller) return;
    const { sessionId: self, requestId } = caller;
    const intake = store.intake(requestId);
    if (
      caller.restrictedPluginId !== 'matters-next' ||
      (intake?.sessionId && intake.sessionId !== self)
    )
      forbidden();
    if (intake?.undoneAt || intake?.lockedStandalone)
      throw new PierError('collaboration_revoked', '该对话已退出自动协作。', 403);
    if (caller.access === 'read' && req.method !== 'GET') forbidden();
    const path = req.method + ' ' + req.routeOptions.url?.slice(('/api' + root).length);
    const { id } = req.params as Route['Params'];
    const query = req.query as Route['Querystring'];
    const body = (req.body ?? {}) as Record<string, unknown>;
    for (const field of ['sessionId', 'callerSessionId', 'supervisorSessionId']) {
      for (const value of [body[field], query[field]]) {
        if (value !== undefined && value !== self) forbidden();
      }
    }
    const binding = self && store.getBinding(self);
    if (!binding || !self) {
      if (intake && (path === 'GET /intake/candidates' || path === 'POST /intake/route')) return;
      forbidden();
    }
    const { matterId, role } = binding;
    if (
      binding.contextMode !== 'collaborate' ||
      binding.workState !== 'active' ||
      store.requireMatter(matterId).status !== 'active'
    )
      forbidden();
    const lead = role === 'coordinator';
    switch (path) {
      case 'GET /context':
      case 'GET /sessions/:id/context':
      case 'GET /matters/:id/context':
        if (
          query.includeDescendants === 'true' ||
          (id && id !== (path === 'GET /sessions/:id/context' ? self : matterId))
        )
          forbidden();
        return;
      case 'GET /matters/:id/memory':
        if (id === matterId) return;
        break;
      case 'PATCH /sessions/:id/note':
        if (id !== self) forbidden();
        body.indexedBy = self;
        return;
      case 'POST /delegations/:id/escalate':
        if (store.forChild(self)?.id !== id) forbidden();
        body.callerSessionId = self;
        return;
      case 'PUT /matters/:id/memory/:key':
      case 'DELETE /matters/:id/memory/:key':
        if (!lead || id !== matterId) forbidden();
        body.updatedBy = self;
        return;
      case 'POST /dispatch':
      case 'POST /delegations':
        if (!lead || body.matterId !== matterId || body.deviceId) forbidden();
        if (path === 'POST /delegations') {
          const target =
            typeof body.childSessionId === 'string'
              ? store.getBinding(body.childSessionId)
              : undefined;
          if (
            !target ||
            target.matterId !== matterId ||
            target.contextMode !== 'collaborate' ||
            target.workState !== 'active'
          )
            forbidden();
        }
        body.supervisorSessionId = self;
        return;
      case 'POST /delegations/:id/review': {
        const delegation = store.getDelegation(id);
        if (!lead || delegation?.matterId !== matterId || delegation.supervisorSessionId !== self)
          forbidden();
        body.callerSessionId = self;
        return;
      }
    }
    forbidden();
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

  host.registerRoutes((raw) => {
    const api = raw as FastifyInstance;
    api.addHook('preHandler', async (req) => authorize(req));
    api.addHook('onSend', async (req, res, payload) => {
      if (req.method !== 'GET' && res.statusCode < 400) change();
      return payload;
    });
    api.get(root + '/workspace', async () => ({
      matters: store.listMatters(),
      bindings: store.bindings(),
      delegations: store.listDelegations(),
      intakes: store.intakes(),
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
      grouping.dismiss(params.id);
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
      grouping.close();
      engine.close();
      store.close();
    },
  };
}
