import { PierError } from '@ai-pier/core';
import type { FastifyInstance } from 'fastify';
import {
  bindPermissionStreamDeps,
  unbindPermissionStreamDeps,
} from '../delta-stream/permission-stream-binding.ts';
import {
  type WorkspaceDispatchPermissionMode,
  type WorkspacePermissionDefaultState,
  type WorkspacePermissionDefaultWriteResult,
  parseWorkspaceDispatchPermissionModeOption,
  workspaceDispatchPermissionModeOptions,
} from '../permission-defaults.ts';
import type { ServerContext } from '../server.ts';
import { registerExecutionPresetRoutes } from './execution-presets.ts';

export const PERMISSION_DEFAULT_REVISION_HEADER = 'X-Pier-Permission-Default-Revision';

export interface WorkspacePermissionDefaultResponse {
  defaultDispatchPermissionMode: WorkspaceDispatchPermissionMode | null;
  revision: number;
}

export function registerWorkspaceSettingsRoutes(api: FastifyInstance, context: ServerContext) {
  const { requireAdmin, workspacePermissionSettings, events, eventBus, principals, shareGrants } =
    context;
  bindPermissionStreamDeps(events, {
    workspacePermissionSettings,
    isAdminRequest: (req) => !shareGrants.has(req) && principals.get(req)?.role === 'admin',
  });
  api.addHook('onClose', async () => {
    unbindPermissionStreamDeps(events, workspacePermissionSettings);
  });

  const readState = async (): Promise<WorkspacePermissionDefaultState> => {
    if (typeof workspacePermissionSettings.getDefaultDispatchPermissionState === 'function') {
      return workspacePermissionSettings.getDefaultDispatchPermissionState();
    }
    const mode = await workspacePermissionSettings.getDefaultDispatchPermissionMode();
    return { mode, revision: mode ? 1 : 0 };
  };

  const writeState = async (
    parsed: WorkspaceDispatchPermissionMode | null,
  ): Promise<WorkspacePermissionDefaultWriteResult> => {
    if (
      typeof workspacePermissionSettings.setDefaultDispatchPermissionModeWithRevision === 'function'
    ) {
      return workspacePermissionSettings.setDefaultDispatchPermissionModeWithRevision(parsed);
    }
    const prev = await workspacePermissionSettings.getDefaultDispatchPermissionMode();
    const mode = await workspacePermissionSettings.setDefaultDispatchPermissionMode(parsed);
    const changed = (prev ?? null) !== (mode ?? null);
    return { mode, revision: changed ? 1 : 0, changed };
  };

  registerExecutionPresetRoutes(api, context);
  api.get(
    '/workspace/permission-default',
    async (req, reply): Promise<WorkspacePermissionDefaultResponse> => {
      requireAdmin(req);
      const { mode, revision } = await readState();
      reply.header(PERMISSION_DEFAULT_REVISION_HEADER, String(revision));
      return { defaultDispatchPermissionMode: mode ?? null, revision };
    },
  );

  api.put<{ Body: { defaultDispatchPermissionMode?: unknown } }>(
    '/workspace/permission-default',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            defaultDispatchPermissionMode: {
              type: 'string',
              enum: [...workspaceDispatchPermissionModeOptions],
            },
          },
        },
      },
    },
    async (req, reply): Promise<WorkspacePermissionDefaultResponse> => {
      requireAdmin(req);
      const parsed = parseWorkspaceDispatchPermissionModeOption(
        req.body?.defaultDispatchPermissionMode,
      );
      if (parsed === undefined) {
        throw new PierError(
          'invalid_request',
          '工作区默认权限档位无效，可选 full-access / auto / ask / read-only / unset。',
          400,
        );
      }
      const { mode, revision, changed } = await writeState(parsed);
      if (changed) {
        try {
          await eventBus.publish({
            type: 'workspace.permission-default.changed',
            revision,
            defaultDispatchPermissionMode: mode ?? null,
          });
        } catch (error) {
          req.log.warn(
            { revision, error: error instanceof Error ? error.message : String(error) },
            'pier.permission_default.event_publish_failed',
          );
        }
      }
      reply.header(PERMISSION_DEFAULT_REVISION_HEADER, String(revision));
      return { defaultDispatchPermissionMode: mode ?? null, revision };
    },
  );
}
