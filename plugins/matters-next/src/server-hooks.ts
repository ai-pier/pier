import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { collaborationPrompt, creationSchema, parse, type Creation } from './model.ts';
import type { MattersStore } from './store.ts';
import { intakePrompt, supportsIntake } from './intake.ts';
import type { Grouping } from './grouping.ts';
import type { DelegationEngine } from './engine.ts';
import { emitDelegation } from './events.ts';
import { assertLocalDeviceId } from './server-auth.ts';

const intakeMode = z.strictObject({ mode: z.enum(['auto', 'standalone', 'organize']) });
function creation(data?: Record<string, unknown>) {
  const input = data?.['matters-next'];
  if (intakeMode.safeParse(input).success) return;
  return parse(creationSchema.optional(), input);
}

export function registerSessionHooks(
  host: PierPluginServerHost,
  store: MattersStore,
  grouping: Grouping,
  engine: DelegationEngine,
) {
  const change = () => host.notifyWorkspaceChange();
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
    target: Parameters<MattersStore['createDelegation']>[1] & {
      agent: string;
      settings?: { provider?: string };
      isMixedRuntime?: boolean;
    },
  ) {
    const { matterId, goal, supervisorSessionId } = context;
    const result = store.transaction(() => {
      const prior = store.getBinding(id);
      if (prior) {
        if (prior.introducedRequestId !== requestId || prior.matterId !== matterId)
          throw new PierError('session_assigned', '该会话已绑定。', 409);
        return { binding: prior, delegation: store.forChild(id), created: false };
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
      return { binding: indexed, delegation, created: true };
    });
    if (result.created && result.delegation) {
      emitDelegation(host, result.delegation, {
        type: 'delegation.dispatched',
        agent: target.agent,
        provider: target.settings?.provider,
        isMixedRuntime: target.isMixedRuntime,
      });
    }
    return result;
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
      if (typeof reqDeviceId === 'string') await assertLocalDeviceId(host, reqDeviceId);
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
          .map((d) => {
            let metadata;
            if (d.status === 'needs-human') {
              const matterTitle = store.requireMatter(d.matterId).title;
              metadata = {
                matterId: d.matterId,
                ...(matterTitle && { matterTitle }),
                delegationId: d.id,
                supervisorSessionId: d.supervisorSessionId,
                childSessionId: d.childSessionId,
                escalationRevision: d.escalation?.escalationRevision ?? d.reviewRev,
                options: d.escalation?.options ?? [],
              };
            }
            return {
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
              ...(metadata && { metadata }),
            };
          }),
  );

  return { change, supervisor, attach, off };
}
