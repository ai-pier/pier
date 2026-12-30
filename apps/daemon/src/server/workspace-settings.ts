import { PierError } from '@ai-pier/core';
import type { FastifyInstance } from 'fastify';
import {
  type WorkspaceDispatchPermissionMode,
  parseWorkspaceDispatchPermissionModeOption,
  workspaceDispatchPermissionModeOptions,
} from '../permission-defaults.ts';
import type { ServerContext } from '../server.ts';
import { registerExecutionPresetRoutes } from './execution-presets.ts';

export interface WorkspacePermissionDefaultResponse {
  defaultDispatchPermissionMode: WorkspaceDispatchPermissionMode | null;
}

export function registerWorkspaceSettingsRoutes(api: FastifyInstance, context: ServerContext) {
  const { requireAdmin, workspacePermissionSettings, events } = context;
  registerExecutionPresetRoutes(api, context);
  api.get(
    '/workspace/permission-default',
    async (req): Promise<WorkspacePermissionDefaultResponse> => {
      requireAdmin(req);
      const mode = await workspacePermissionSettings.getDefaultDispatchPermissionMode();
      return { defaultDispatchPermissionMode: mode ?? null };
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
    async (req): Promise<WorkspacePermissionDefaultResponse> => {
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
      const mode = await workspacePermissionSettings.setDefaultDispatchPermissionMode(parsed);
      await events.notifyDirectoryChange();
      return { defaultDispatchPermissionMode: mode ?? null };
    },
  );
}
