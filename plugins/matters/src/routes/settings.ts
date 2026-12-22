import { DEFAULT_ROLE_PROMPTS } from '../prompts.ts';
import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { experimentalSettingsPatch } from '../model.ts';
import type { MatterRouteContext } from './context.ts';

export function registerSettingsRoutes(
  api: FastifyInstance,
  { host, store, assertNoMatterGrant }: MatterRouteContext,
) {
  function assertAdmin(req: unknown) {
    assertNoMatterGrant(req);
    if (host.getRequestPrincipal(req)?.role !== 'admin')
      throw new PierError('forbidden', '仅管理员可访问事项实验设置。', 403);
  }

  api.get('/matters/settings', async (req) => {
    assertAdmin(req);
    return { ...(await store.getExperimentalSettings()), defaultRolePrompts: DEFAULT_ROLE_PROMPTS };
  });
  api.patch('/matters/settings', async (req) => {
    assertAdmin(req);
    const patch = experimentalSettingsPatch.safeParse(req.body);
    if (!patch.success)
      throw new PierError('invalid_request', '事项实验设置无效，请检查字段和角色提示词长度。', 400);
    const settings = await store.updateExperimentalSettings(patch.data);
    host.notifyWorkspaceChange();
    return settings;
  });
}
