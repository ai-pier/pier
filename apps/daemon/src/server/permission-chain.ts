import type { FastifyInstance } from 'fastify';
import type { PluginServerHost } from '../plugin-server.ts';
import {
  applyCreatePermissionChain,
  resolveCreatePermissionMode,
  type CreatePermissionResolutionDeps,
  type RegisteredPermissionResolver,
  type WorkspacePermissionSettingsStore,
} from '../permission-defaults.ts';

export interface PermissionChainContext {
  extensionHost: PluginServerHost;
  permissionDefaultResolvers: readonly RegisteredPermissionResolver[];
  workspacePermissionSettings: WorkspacePermissionSettingsStore;
  app: FastifyInstance;
}

/**
 * Bind the runtime-neutral resolution chain to concrete daemon capabilities:
 * the target runtime catalog, the effective caller-session mode (including
 * remembered locks), opaque plugin resolvers and the persisted workspace tier.
 */
export function createPermissionResolutionDeps(
  context: PermissionChainContext,
): CreatePermissionResolutionDeps {
  return {
    permissionModes: (agent, deviceId) => context.extensionHost.permissionModes(agent, deviceId),
    readSessionPermissionMode: async (sessionId) => {
      const configuration = await context.extensionHost.readSessionConfiguration(sessionId);
      return configuration.replySelection?.permissionMode;
    },
    resolvers: context.permissionDefaultResolvers,
    workspaceDefault: () => context.workspacePermissionSettings.getDefaultDispatchPermissionMode(),
    warn: (code, message, error) => {
      context.app.log.warn(
        { code, error: error instanceof Error ? error.message : String(error) },
        message,
      );
    },
  };
}

export { applyCreatePermissionChain, resolveCreatePermissionMode };
