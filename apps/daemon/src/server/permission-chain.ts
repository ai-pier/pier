import type { FastifyInstance } from 'fastify';
import type { JournalStorage, StorageDriver } from '../storage/types.ts';
import type { PluginServerHost } from '../plugin-server.ts';
import {
  WorkspacePermissionSettingsStore,
  applyCreatePermissionChain,
  resolveCreatePermissionMode,
  type CreatePermissionResolutionDeps,
  type RegisteredPermissionResolver,
  type WorkspacePermissionSettings,
} from '../permission-defaults.ts';

export function resolveWorkspacePermissionSettings(
  journal: Pick<JournalStorage, 'workspacePermissionSettings' | 'directory'>,
  driver?: StorageDriver,
): WorkspacePermissionSettings {
  const settings = journal.workspacePermissionSettings;
  if (settings === undefined && driver !== 'postgres') {
    return new WorkspacePermissionSettingsStore(journal.directory);
  }
  if (
    typeof settings?.getDefaultDispatchPermissionMode !== 'function' ||
    typeof settings.setDefaultDispatchPermissionMode !== 'function'
  ) {
    throw new Error('Missing or invalid journal.workspacePermissionSettings');
  }
  return settings;
}

export interface PermissionChainContext {
  extensionHost: PluginServerHost;
  permissionDefaultResolvers: readonly RegisteredPermissionResolver[];
  workspacePermissionSettings: WorkspacePermissionSettings;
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
