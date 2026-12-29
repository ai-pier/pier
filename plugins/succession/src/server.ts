import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError, type AttentionItem } from '@ai-pier/core';
import type { PierPluginServerHost, PluginPrincipal } from '@ai-pier/core/plugin';
import {
  policyPatchSchema,
  snoozeRequestSchema,
  successionProposalStatuses,
  triggerSuccessionSchema,
  type SuccessionGroupSummary,
  type SuccessionPolicy,
  type SuccessionPluginOptions,
  type SuccessionProposal,
  type SuccessionProposalStatus,
} from './model.ts';
import { SuccessionEngine } from './engine.ts';
import { resolveSuccessionProfile } from './strategy.ts';
import { SqliteSuccessionStore } from './store-sqlite.ts';
import { PostgresSuccessionStore } from './store-postgres.ts';
import type { SuccessionStoreLike } from './store-types.ts';
import { successionTools } from './tools.ts';

function requireAdminForPolicy(host: PierPluginServerHost, req: FastifyRequest): void {
  const principal = host.getRequestPrincipal(req);
  if (!principal || principal.role !== 'admin') {
    throw new PierError('forbidden', '仅管理员可修改全局自动换代策略。', 403);
  }
}

function assertTargetOverrideAllowed(
  host: PierPluginServerHost,
  req: FastifyRequest,
  targetOverride: unknown,
): void {
  if (targetOverride === undefined) return;
  const principal = host.getRequestPrincipal(req);
  if (!principal || principal.role !== 'admin') {
    throw new PierError('forbidden', '仅管理员可指定 targetOverride 覆写目标会话配置。', 403);
  }
}

async function authorizeProposalAccess(
  host: PierPluginServerHost,
  req: FastifyRequest,
  action: 'read' | 'write',
  proposal: SuccessionProposal,
): Promise<boolean> {
  const principal = host.getRequestPrincipal(req);
  if (!principal) return false;
  if (principal.role === 'admin') return true;
  const resourceOk = await host.authorizeResource(req, action, {
    type: 'succession_proposal',
    id: proposal.id,
    ...(proposal.ownerId && { ownerId: proposal.ownerId }),
  });
  if (!resourceOk) return false;
  return host.authorizeSession(req, action === 'write' ? 'reply' : 'read', proposal.sessionId);
}

async function readPolicyGroups(
  host: PierPluginServerHost,
  req: FastifyRequest,
  principal: PluginPrincipal,
  policy: SuccessionPolicy,
  store: SuccessionStoreLike,
) {
  const groups = new Map<string, SuccessionGroupSummary>();
  const admin = principal.role === 'admin';
  for (const c of (await host.listSuccessionCandidates?.()) ?? []) {
    if (groups.has(c.groupId)) continue;
    if (
      !admin &&
      c.ownerId !== principal.id &&
      !(await host.authorizeSession(req, 'read', c.sessionId))
    ) {
      continue;
    }
    groups.set(c.groupId, {
      groupId: c.groupId,
      groupTitle: c.groupTitle.trim() || c.groupId,
      active: true,
      sessionId: c.sessionId,
    });
  }

  if (groups.size) {
    const catalog = await host.listSessions?.().catch(() => {
      host.log('warn', 'pier.succession.policy_catalog_unavailable');
    });
    const active = new Set([...groups.values()].map((group) => group.sessionId));
    const sessions = new Map(
      catalog?.sessions.filter((s) => active.has(s.id)).map((s) => [s.id, s]),
    );
    for (const group of groups.values()) {
      const id = group.sessionId!;
      const session = sessions.get(id);
      group.agent = session?.agent;
      group.model = session?.model;
      if (!group.agent || !group.model) {
        // Offline sessions can still be configured by group, without assuming a model.
        const cfg = await host.readSessionConfiguration?.(id).catch(() => {
          host.log('debug', 'pier.succession.policy_configuration_unavailable', { sessionId: id });
        });
        group.agent = cfg?.session.agent ?? group.agent;
        group.model = cfg?.replySelection?.model ?? cfg?.session.model ?? group.model;
      }
    }
  }

  const exempt = new Set(policy.exemptGroupIds);
  if (admin) {
    for (const groupId of new Set([...Object.keys(policy.groupOverrides), ...exempt])) {
      if (groups.has(groupId)) continue;
      const [latest] = await store.listProposals({ groupId, limit: 1 });
      groups.set(groupId, {
        groupId,
        groupTitle: latest?.groupTitle.trim() || groupId,
        active: false,
      });
    }
  }
  for (const group of groups.values()) {
    const { mode, preset, calibrationStatus } = resolveSuccessionProfile(policy, group);
    group.calibrationStatus = calibrationStatus;
    group.effectivePreset = exempt.has(group.groupId) ? 'disabled' : preset;
    group.effectiveMode =
      group.effectivePreset === 'disabled'
        ? 'disabled'
        : !policy.autoEnabled && mode === 'auto'
          ? 'remind_only'
          : mode;
  }
  return groups;
}

export async function registerSuccessionServer(
  host: PierPluginServerHost,
  options: SuccessionPluginOptions = {},
): Promise<{ close(): Promise<void> }> {
  let store: SuccessionStoreLike;
  if (host.database) {
    const pgStore = new PostgresSuccessionStore(host.database);
    await pgStore.init();
    store = pgStore;
  } else {
    store = new SqliteSuccessionStore(host.stateDir);
  }

  const engine = new SuccessionEngine(store, host, options);
  const unsubscribes: Array<() => void> = [];

  for (const tool of successionTools) {
    host.registerAgentTool(tool);
  }

  unsubscribes.push(host.onHumanSend((sessionId) => engine.handleHumanSend(sessionId)));
  unsubscribes.push(host.onEvent((event) => engine.handleEvent(event)));

  host.registerAttentionProvider(async (ctx) => {
    const reminded = await store.listProposals({ statuses: ['reminded'] });
    const filterSet = ctx.sessionIds !== undefined ? new Set(ctx.sessionIds) : undefined;
    const items: AttentionItem[] = [];
    for (const proposal of reminded) {
      if (filterSet && !filterSet.has(proposal.sessionId)) continue;
      if (ctx.principal?.role === 'user') {
        const allowed = ctx.request
          ? await host.authorizeResource(ctx.request, 'read', {
              type: 'succession_proposal',
              id: proposal.id,
              ...(proposal.ownerId && { ownerId: proposal.ownerId }),
            })
          : proposal.ownerId === ctx.principal.id;
        if (!allowed) continue;
      }
      items.push({
        id: `plugin:succession:proposal:${proposal.id}`,
        source: 'succession',
        reason: 'needs-human',
        severity: 'warning',
        title: `主控建议退休换代：${proposal.groupTitle}`,
        summary: proposal.triggeredReasons.join('；') || '已触发退休换代阈值',
        sessionId: proposal.sessionId,
        resourceId: proposal.id,
        parentResourceId: proposal.groupId,
        at: proposal.remindedAt,
        dismissible: false,
        metadata: {
          proposalId: proposal.id,
          groupId: proposal.groupId,
          profileId: proposal.profileId,
          profileMode: proposal.profileMode ?? 'remind_only',
          calibrationStatus: proposal.calibrationStatus ?? 'experimental',
          autoExecuteAt: proposal.autoExecuteAt,
          triggeredReasons: proposal.triggeredReasons,
        },
      });
    }
    return items;
  });

  host.registerRoutes(
    (rawApi) => {
      const api = rawApi as FastifyInstance;

      api.get('/plugins/succession/policy', async (req) => {
        const principal = host.getRequestPrincipal(req);
        if (!principal) {
          throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
        }
        const policy = await engine.getPolicy();
        const groups = await readPolicyGroups(host, req, principal, policy, store);
        const canEdit = principal.role === 'admin';
        return {
          policy: canEdit
            ? policy
            : {
                ...policy,
                groupOverrides: Object.fromEntries(
                  Object.entries(policy.groupOverrides).filter(([id]) => groups.has(id)),
                ),
                exemptGroupIds: policy.exemptGroupIds.filter((id) => groups.has(id)),
              },
          canEdit,
          groups: [...groups.values()],
        };
      });

      api.patch<{ Body: unknown }>('/plugins/succession/policy', async (req) => {
        requireAdminForPolicy(host, req);
        const parsed = policyPatchSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new PierError(
            'invalid_request',
            `策略参数无效：${parsed.error.issues[0]?.message ?? 'unknown'}`,
            400,
          );
        }
        const policy = await engine.updatePolicy(parsed.data);
        return { policy };
      });

      api.get<{
        Querystring: { sessionId?: string; groupId?: string; status?: string; limit?: string };
      }>('/plugins/succession/proposals', async (req) => {
        const statusParam = req.query.status?.trim();
        let statuses: SuccessionProposalStatus[] | undefined;
        if (statusParam) {
          const parts = statusParam
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          for (const part of parts) {
            if (!successionProposalStatuses.includes(part as SuccessionProposalStatus)) {
              throw new PierError('invalid_request', `无效的提案状态筛选：${part}`, 400);
            }
          }
          statuses = parts as SuccessionProposalStatus[];
        }
        const limit = req.query.limit ? Number(req.query.limit) : undefined;
        const all = await store.listProposals({
          ...(req.query.sessionId && { sessionId: req.query.sessionId }),
          ...(req.query.groupId && { groupId: req.query.groupId }),
          ...(statuses && { statuses }),
          ...(limit && Number.isFinite(limit) ? { limit } : {}),
        });
        const visible: SuccessionProposal[] = [];
        for (const p of all) {
          if (await authorizeProposalAccess(host, req, 'read', p)) visible.push(p);
        }
        let redirect: { targetSessionId: string; reason?: string } | undefined;
        if (req.query.sessionId) {
          const resolved = await host.resolveSessionTarget?.(req.query.sessionId);
          if (resolved?.targetSessionId) {
            const [canReadFrom, canReadTo] = await Promise.all([
              host.authorizeSession(req, 'read', req.query.sessionId),
              host.authorizeSession(req, 'read', resolved.targetSessionId),
            ]);
            if (canReadFrom && canReadTo) {
              redirect = {
                targetSessionId: resolved.targetSessionId,
                ...(resolved.reason && { reason: resolved.reason }),
              };
            }
          }
        }
        return { proposals: visible, ...(redirect && { redirect }) };
      });

      api.get<{ Querystring: { limit?: string } }>('/plugins/succession/history', async (req) => {
        const limit = req.query.limit ? Number(req.query.limit) : 50;
        const all = await store.listProposals({
          statuses: ['completed', 'failed', 'skipped', 'cancelled'],
          limit: Number.isFinite(limit) ? limit : 50,
        });
        const visible: SuccessionProposal[] = [];
        for (const p of all) {
          if (await authorizeProposalAccess(host, req, 'read', p)) visible.push(p);
        }
        return { history: visible };
      });

      api.post<{ Params: { id: string }; Body: unknown }>(
        '/plugins/succession/proposals/:id/execute',
        async (req) => {
          const proposal = await store.getProposal(req.params.id);
          if (!proposal) throw new PierError('proposal_not_found', '未找到指定的换代提案。', 404);
          if (!(await authorizeProposalAccess(host, req, 'write', proposal))) {
            throw new PierError('forbidden', '无权执行该换代提案。', 403);
          }
          const body =
            req.body && typeof req.body === 'object'
              ? triggerSuccessionSchema.safeParse(req.body)
              : { success: true as const, data: {} };
          if (!body.success) {
            throw new PierError('invalid_request', '执行参数无效。', 400);
          }
          assertTargetOverrideAllowed(host, req, body.data.targetOverride);
          const updated = await engine.executeProposalNow(req.params.id, {
            note: body.data.note,
            distillBeforeCutover: body.data.distillBeforeCutover,
            targetOverride: body.data.targetOverride,
            request: req,
          });
          return { proposal: updated };
        },
      );

      api.post<{ Params: { id: string }; Body: unknown }>(
        '/plugins/succession/proposals/:id/snooze',
        async (req) => {
          const proposal = await store.getProposal(req.params.id);
          if (!proposal) throw new PierError('proposal_not_found', '未找到指定的换代提案。', 404);
          if (!(await authorizeProposalAccess(host, req, 'write', proposal))) {
            throw new PierError('forbidden', '无权暂缓该换代提案。', 403);
          }
          const parsed = snoozeRequestSchema.safeParse(req.body ?? {});
          if (!parsed.success) {
            throw new PierError(
              'invalid_request',
              '暂缓时长参数无效（需为 5-10080 分钟整数）。',
              400,
            );
          }
          const updated = await engine.snoozeProposal(req.params.id, parsed.data.minutes);
          return { proposal: updated };
        },
      );

      api.post<{ Params: { id: string } }>(
        '/plugins/succession/proposals/:id/skip',
        async (req) => {
          const proposal = await store.getProposal(req.params.id);
          if (!proposal) throw new PierError('proposal_not_found', '未找到指定的换代提案。', 404);
          if (!(await authorizeProposalAccess(host, req, 'write', proposal))) {
            throw new PierError('forbidden', '无权跳过该换代提案。', 403);
          }
          const updated = await engine.skipProposal(req.params.id);
          return { proposal: updated };
        },
      );

      api.post<{ Params: { id: string }; Body: unknown }>(
        '/plugins/succession/sessions/:id/trigger',
        async (req) => {
          const sessionId = req.params.id;
          const allowed = await host.authorizeSession(req, 'reply', sessionId);
          if (!allowed) {
            throw new PierError('forbidden', '无权对该会话发起换代交接。', 403);
          }
          const parsed = triggerSuccessionSchema.safeParse(req.body ?? {});
          if (!parsed.success) {
            throw new PierError(
              'invalid_request',
              `换代参数无效：${parsed.error.issues[0]?.message ?? 'unknown'}`,
              400,
            );
          }
          assertTargetOverrideAllowed(host, req, parsed.data.targetOverride);
          const proposal = await engine.triggerSessionSuccession(sessionId, parsed.data, req);
          return { proposal };
        },
      );
    },
    { allowUserPrincipals: true },
  );

  await engine.start();

  return {
    async close() {
      for (const stop of unsubscribes.splice(0)) stop();
      engine.close();
      await store.close();
    },
  };
}
