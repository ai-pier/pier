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
  SessionCreationHook,
} from '@ai-pier/core/plugin';
import { WorkspacePermissionSettingsStore } from '../permission-defaults.ts';
import type { StreamContext } from '../server.ts';
export function createSessionHooks({
  service,
  app,
  principals,
  journal,
  isInternalAgentToolRequest,
}: StreamContext) {
  const workspacePermissionSettings = new WorkspacePermissionSettingsStore(journal.directory);
  const humanSendListeners = new Set<(sessionId: string) => void>();
  const humanSendLifecycleListeners = new Set<(event: HumanSendLifecycleEvent) => void>();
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
  const sessionCreatedListeners = new Set<
    (info: {
      sessionId: string;
      agent: Agent;
      cwd: string;
      deviceId?: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      pluginData?: Record<string, unknown>;
    }) => void | Promise<void>
  >();
  const creationHooks: Array<{ pluginId: string; hook: SessionCreationHook }> = [];
  const permissionDefaultResolvers: Array<{
    pluginId: string;
    resolve: DefaultPermissionModeResolver;
  }> = [];
  function localCreation(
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
      !pluginData ||
      input.pierMcp ||
      principals.get(req)?.role !== 'admin' ||
      isInternalAgentToolRequest(req.headers) ||
      !service.creationCapabilities(input.agent).pierMcp
    )
      return;
    let result: { text: string; restrictedPluginId: string; pierMcp: PierMcpAccess } | undefined;
    const readOnly =
      input.pierMcp === 'read' || isReadOnlyPermissionMode(input.settings?.permissionMode);
    for (const { pluginId, hook } of creationHooks) {
      const contribution = hook({
        requestId: input.requestId,
        agent: input.agent,
        cwd: input.cwd,
        text: input.text,
        pluginData,
      });
      if (!contribution?.restrictedMcp) continue;
      if (result) throw new PierError('plugin_conflict', '会话只能启用一个受限插件。', 409);
      result = {
        text: contribution.text,
        restrictedPluginId: pluginId,
        pierMcp: readOnly ? 'read' : 'read-write',
      };
    }
    return result;
  }
  const createPromptContributors: Array<
    (input: {
      text: string;
      pierMcp?: PierMcpAccess;
      pluginData?: Record<string, unknown>;
      request?: unknown;
    }) => Promise<string> | string
  > = [];
  const sendPromptContributors: Array<
    (input: {
      sessionId: string;
      text: string;
      requestId: string;
      pierMcp?: PierMcpAccess;
      isHumanSend: boolean;
    }) =>
      | Promise<{ text: string; onDelivered?(): void | Promise<void> }>
      | { text: string; onDelivered?(): void | Promise<void> }
  > = [];

  async function applyCreatePromptContributors(
    text: string,
    pierMcp: PierMcpAccess | undefined,
    pluginData: Record<string, unknown> | undefined,
    request?: unknown,
  ): Promise<string> {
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

    let next = text;
    for (const contributor of createPromptContributors) {
      next = await contributor({ text: next, pierMcp, pluginData, request });
    }
    return next;
  }

  async function applySendPromptContributors(input: {
    sessionId: string;
    text: string;
    requestId: string;
    pierMcp?: PierMcpAccess;
    isHumanSend: boolean;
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

  async function notifySessionCreated(info: {
    sessionId: string;
    agent: Agent;
    cwd: string;
    deviceId?: string;
    requestId: string;
    pierMcp?: PierMcpAccess;
    pluginData?: Record<string, unknown>;
  }) {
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
  }

  return {
    humanSendListeners,
    humanSendLifecycleListeners,
    emitHumanSend,
    sessionCreatedListeners,
    creationHooks,
    permissionDefaultResolvers,
    workspacePermissionSettings,
    localCreation,
    createPromptContributors,
    sendPromptContributors,
    applyCreatePromptContributors,
    applySendPromptContributors,
    notifySessionCreated,
  };
}
