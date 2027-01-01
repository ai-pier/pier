import { type FastifyRequest } from 'fastify';
import {
  PierError,
  isReadOnlyPermissionMode,
  type Agent,
  type PierMcpAccess,
  type ReplySettings,
} from '@ai-pier/core';
import type {
  DefaultPermissionModeResolver,
  HumanSendLifecycleEvent,
  PeerMessageContributor,
  PluginOperationRecord,
  PluginQuotaOverviewProvider,
  PluginRoutingScopeAuthorizer,
  SessionCreationHook,
  SessionCreatedInfo,
} from '@ai-pier/core/plugin';
import type { ReconciledOperationEvent } from '../storage/types.ts';
import type { StreamContext } from '../server.ts';
export function createSessionHooks({
  service,
  journal,
  shutdown,
  app,
  principals,
  isInternalAgentToolRequest,
  isInternalAutomationRequest,
}: StreamContext) {
  const humanSendListeners = new Set<(sessionId: string) => void>();
  const humanSendLifecycleListeners = new Set<(event: HumanSendLifecycleEvent) => void>();
  const operationReconciledListeners = new Set<(record: PluginOperationRecord) => void>();
  function emitOperationReconciledRecord(event: ReconciledOperationEvent) {
    if (!operationReconciledListeners.size) return;
    const record: PluginOperationRecord = {
      requestId: event.requestId,
      sessionId: event.sessionId,
      kind: event.kind,
      state: event.outcome.state,
      ...(event.outcome.state === 'completed'
        ? { receipt: event.outcome.receipt }
        : { error: event.outcome.error }),
    };
    for (const listener of [...operationReconciledListeners]) {
      try {
        listener(structuredClone(record));
      } catch (err) {
        app.log.warn(
          {
            requestId: event.requestId,
            sessionId: event.sessionId,
            kind: event.kind,
            state: event.outcome.state,
            code: err instanceof PierError ? err.code : 'plugin_operation_reconciled_failed',
          },
          'pier.plugin.operation_reconciled_failed',
        );
      }
    }
  }
  function emitHumanSend(event: HumanSendLifecycleEvent) {
    for (const listener of [...humanSendLifecycleListeners]) {
      try {
        listener(event);
      } catch {
        app.log.warn(
          { sessionId: event.sessionId, requestId: event.requestId, phase: event.phase },
          'pier.plugin.human_send_hook_failed',
        );
      }
    }
  }
  const sessionCreatedListeners = new Set<(info: SessionCreatedInfo) => void | Promise<void>>();
  const creationHooks: Array<{ pluginId: string; hook: SessionCreationHook }> = [];
  const permissionDefaultResolvers: Array<{
    pluginId: string;
    resolve: DefaultPermissionModeResolver;
  }> = [];
  const quotaOverviewProviders: Array<{
    pluginId: string;
    provider: PluginQuotaOverviewProvider;
  }> = [];
  const routingScopeAuthorizers: Array<{
    pluginId: string;
    authorizer: PluginRoutingScopeAuthorizer;
  }> = [];
  async function localCreation(
    req: FastifyRequest,
    input: {
      agent: Agent;
      cwd: string;
      text: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      settings?: ReplySettings;
    },
    pluginData?: Record<string, unknown>,
  ) {
    if (
      !creationHooks.length ||
      principals.get(req)?.role !== 'admin' ||
      isInternalAgentToolRequest(req.headers) ||
      isInternalAutomationRequest(req.headers)
    )
      return;
    validatePluginData(pluginData);
    const supportsPierMcp = !!service.creationCapabilities(input.agent).pierMcp;
    const readOnly = isReadOnlyPermissionMode(input.settings?.permissionMode);
    let text = input.text;
    let pierMcp = input.pierMcp;
    let restrictedPluginId: string | undefined;
    for (const { pluginId, hook } of creationHooks) {
      const contribution = await hook({
        requestId: input.requestId,
        agent: input.agent,
        cwd: input.cwd,
        text,
        pluginData,
        pierMcp,
        supportsPierMcp,
        settings: input.settings,
      });
      if (!contribution) continue;
      text = contribution.text;
      if (contribution.restrictedMcp) {
        if (pierMcp || !supportsPierMcp)
          throw new PierError('plugin_conflict', '无法为该会话启用受限插件。', 409);
        restrictedPluginId = pluginId;
        pierMcp = readOnly ? 'read' : 'read-write';
      } else if (contribution.pierMcp && !input.pierMcp && supportsPierMcp) {
        if (restrictedPluginId)
          throw new PierError('plugin_conflict', '受限插件与标准 MCP 权限冲突。', 409);
        pierMcp = readOnly ? 'read' : contribution.pierMcp;
      }
    }
    return { text, pierMcp, ...(restrictedPluginId && { restrictedPluginId }) };
  }
  const createPromptContributors: Array<
    (input: {
      text: string;
      pierMcp?: PierMcpAccess;
      pluginData?: Record<string, unknown>;
      request?: unknown;
    }) => Promise<string> | string
  > = [];
  const peerMessageContributors: PeerMessageContributor[] = [];
  const sendPromptContributors: Array<
    (input: {
      sessionId: string;
      text: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      isHumanSend: boolean;
      localAdminInput?: boolean;
    }) =>
      | Promise<{ text: string; onDelivered?(): void | Promise<void> }>
      | { text: string; onDelivered?(): void | Promise<void> }
  > = [];

  function validatePluginData(pluginData?: Record<string, unknown>) {
    if (pluginData !== undefined) {
      const invalid = () =>
        new PierError('invalid_request', 'pluginData must be a JSON object within 64 KiB', 400);
      if (!pluginData || Object.getPrototypeOf(pluginData) !== Object.prototype) throw invalid();
      try {
        const json = JSON.stringify(pluginData, (_key, value) => {
          if (
            (typeof value === 'number' && !Number.isFinite(value)) ||
            ['function', 'symbol', 'bigint'].includes(typeof value)
          )
            throw invalid();
          return value;
        });
        if (Buffer.byteLength(json) > 65536) throw invalid();
      } catch {
        throw invalid();
      }
    }
  }

  const MAX_FINAL_CREATE_PROMPT_CHARS = 64_000;

  async function applyCreatePromptContributors(
    text: string,
    pierMcp: PierMcpAccess | undefined,
    pluginData: Record<string, unknown> | undefined,
    request?: unknown,
  ): Promise<string> {
    validatePluginData(pluginData);
    let next = text;
    for (const contributor of createPromptContributors) {
      next = await contributor({ text: next, pierMcp, pluginData, request });
    }
    if (next.length > MAX_FINAL_CREATE_PROMPT_CHARS) {
      throw new PierError(
        'invalid_request',
        `首条消息（含关联会话摘要或插件上下文）长度为 ${next.length} 字符，超过 ${MAX_FINAL_CREATE_PROMPT_CHARS} 字符上限，请精简指令或减少引用后重试。`,
        400,
      );
    }
    return next;
  }

  async function applySendPromptContributors(input: {
    sessionId: string;
    text: string;
    requestId: string;
    pierMcp?: PierMcpAccess;
    isHumanSend: boolean;
    localAdminInput?: boolean;
  }): Promise<{ text: string; onDelivered: Array<() => void | Promise<void>> }> {
    if (!sendPromptContributors.length) return { text: input.text, onDelivered: [] };
    let next = input.text;
    const onDelivered: Array<() => void | Promise<void>> = [];
    for (const contributor of sendPromptContributors) {
      const result = await contributor({ ...input, text: next });
      next = result.text;
      if (result.onDelivered) onDelivered.push(result.onDelivered);
    }
    return { text: next, onDelivered };
  }

  const inFlightSessionCreated = new Map<string, Promise<void>>();
  let pluginsReady = false;
  let drainingSessionCreated: Promise<void> | undefined;
  let drainPendingAgain = false;

  async function notifySessionCreated(info: SessionCreatedInfo) {
    const existing = inFlightSessionCreated.get(info.requestId);
    if (existing) return existing;
    const run = (async () => {
      for (const listener of [...sessionCreatedListeners]) {
        try {
          await listener(info);
        } catch (err) {
          app.log.warn(
            {
              code: err instanceof PierError ? err.code : 'session_created_failed',
              sessionId: info.sessionId,
              requestId: info.requestId,
            },
            'pier.plugin.session_created_failed',
          );
          throw new PierError(
            'plugin_binding_failed',
            '原生会话已创建，插件写入失败。请按操作标识核对回执。',
            500,
          );
        }
      }
      await journal.clearPendingSessionCreated?.(info.requestId);
    })();
    inFlightSessionCreated.set(info.requestId, run);
    try {
      await run;
    } finally {
      if (inFlightSessionCreated.get(info.requestId) === run) {
        inFlightSessionCreated.delete(info.requestId);
      }
    }
  }

  const drainPendingSessionCreated = () => {
    if (!pluginsReady || shutdown.signal.aborted) return;
    if (drainingSessionCreated) {
      drainPendingAgain = true;
      return;
    }
    drainingSessionCreated = (async () => {
      try {
        do {
          drainPendingAgain = false;
          const pending = (await journal.listPendingSessionCreated?.()) ?? [];
          for (const info of pending) {
            if (shutdown.signal.aborted) break;
            try {
              await notifySessionCreated(info);
            } catch (error) {
              app.log.warn(
                {
                  requestId: info.requestId,
                  sessionId: info.sessionId,
                  code: error instanceof PierError ? error.code : 'session_created_failed',
                },
                'pier.plugin.pending_session_created_failed',
              );
            }
          }
        } while (drainPendingAgain && !shutdown.signal.aborted);
      } finally {
        drainingSessionCreated = undefined;
      }
    })();
  };
  const unsubscribePendingCreated = journal.onPendingSessionCreated?.(() =>
    drainPendingSessionCreated(),
  );
  const pendingReconciledOps: ReconciledOperationEvent[] = [];
  const emitReconciledOperation = (event: ReconciledOperationEvent) => {
    if (!pluginsReady) {
      pendingReconciledOps.push(event);
      return;
    }
    if (shutdown.signal.aborted) return;
    emitOperationReconciledRecord(event);
    if (event.kind !== 'message' || !event.humanSend) return;
    const identityFields = {
      ...(event.humanSend.submissionId && { submissionId: event.humanSend.submissionId }),
      ...(event.humanSend.principalId && { principalId: event.humanSend.principalId }),
    };
    if (event.outcome.state === 'completed') {
      emitHumanSend({
        sessionId: event.sessionId,
        requestId: event.requestId,
        ...identityFields,
        phase: 'delivered',
        delivery: event.humanSend.delivery,
        receipt: event.outcome.receipt,
      });
    } else {
      emitHumanSend({
        sessionId: event.sessionId,
        requestId: event.requestId,
        ...identityFields,
        phase: 'failed',
        code: event.outcome.error.code,
        deliveryUnknown:
          event.outcome.state === 'unknown' || event.outcome.error.code === 'delivery_unknown',
      });
    }
  };
  const unsubscribeReconciledOp = journal.onOperationReconciled?.(emitReconciledOperation);

  return {
    humanSendListeners,
    humanSendLifecycleListeners,
    operationReconciledListeners,
    emitHumanSend,
    sessionCreatedListeners,
    creationHooks,
    permissionDefaultResolvers,
    quotaOverviewProviders,
    routingScopeAuthorizers,
    localCreation,
    createPromptContributors,
    sendPromptContributors,
    peerMessageContributors,
    applyCreatePromptContributors,
    applySendPromptContributors,
    notifySessionCreated,
    async onPluginsReady() {
      pluginsReady = true;
      for (const event of pendingReconciledOps.splice(0)) emitReconciledOperation(event);
      drainPendingSessionCreated();
      await drainingSessionCreated;
    },
    closeSessionHooks() {
      unsubscribePendingCreated?.();
      unsubscribeReconciledOp?.();
      pendingReconciledOps.length = 0;
      operationReconciledListeners.clear();
    },
  };
}
