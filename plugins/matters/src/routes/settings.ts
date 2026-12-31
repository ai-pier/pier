import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  applyInput,
  customInput,
  listQuery,
  namedPreview,
  previewInput,
  providerChoices,
  previewPresets,
  type PreviewInput,
} from '../dispatch-presets.ts';
import { activeVersion, fingerprint, snapshot, stalePreview } from '../preset-store.ts';
import { mergeExperimentalSettings } from '../store-logic.ts';
import { DEFAULT_ROLE_PROMPTS } from '../prompts.ts';
import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import { experimentalSettingsPatch, experimentalSettingsSchema } from '../model.ts';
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
    const patch = experimentalSettingsPatch
      .extend({ expectedSettings: experimentalSettingsSchema.optional() })
      .safeParse(req.body);
    if (!patch.success)
      throw new PierError('invalid_request', '事项实验设置无效，请检查字段和角色提示词长度。', 400);
    const { expectedSettings, ...updates } = patch.data;
    const library = expectedSettings ? await store.getPresetLibrary() : undefined;
    const settings = await store.updateExperimentalSettings(
      updates,
      library ? { expected: fingerprint(expectedSettings, library), library } : undefined,
    );
    host.notifyWorkspaceChange();
    return settings;
  });

  async function readState() {
    const [settings, library] = await Promise.all([
      store.getExperimentalSettings(),
      store.getPresetLibrary(),
    ]);
    return { settings, library };
  }

  api.get('/matters/dispatch-presets', async (req) => {
    assertAdmin(req);
    const query = listQuery.safeParse(req.query);
    if (!query.success) throw new PierError('invalid_request', '设备参数无效。', 400);
    const { settings, library } = await readState();
    return previewPresets(host, req, settings, library, query.data, true);
  });

  async function preview(req: unknown, input: PreviewInput) {
    const { settings, library } = await readState();
    const list = await previewPresets(host, req, settings, library, input);
    const candidate = list.undo ?? list.presets[0]!;
    return { settings, library, list, candidate };
  }

  api.get('/matters/dispatch-presets/preview', async (req) => {
    assertAdmin(req);
    const query = namedPreview
      .extend({
        providers: z
          .string()
          .transform((raw) => {
            try {
              return JSON.parse(raw) as unknown;
            } catch {
              return null;
            }
          })
          .pipe(providerChoices)
          .optional(),
        preserveExisting: z.stringbool().optional(),
      })
      .safeParse(req.query);
    if (!query.success) throw new PierError('invalid_request', '搭配参数无效。', 400);
    return describe(req, query.data);
  });
  api.post('/matters/dispatch-presets/preview', async (req) => {
    assertAdmin(req);
    const body = previewInput.safeParse(req.body);
    if (!body.success) throw new PierError('invalid_request', '搭配参数无效。', 400);
    return describe(req, body.data);
  });

  async function describe(req: unknown, input: PreviewInput) {
    const { candidate, list } = await preview(req, input);
    return {
      ...candidate,
      version: list.version,
      current: list.current,
      currentEnabled: list.enabled,
      pilotEnabled: list.pilotEnabled,
    };
  }

  api.post('/matters/dispatch-presets/apply', async (req) => {
    assertAdmin(req);
    const body = applyInput.safeParse(req.body);
    if (!body.success)
      throw new PierError('invalid_request', '应用搭配需要预览令牌和明确确认。', 400);
    const { settings, library, list, candidate } = await preview(req, body.data);
    if (candidate.token !== body.data.token) throw stalePreview();
    if (candidate.status !== 'ready')
      throw new PierError(
        'preset_unavailable',
        candidate.issues.find((x) => x.blocking)!.message,
        409,
      );
    const { enabled, profiles, skippedRoles } = candidate;
    if (
      !Object.keys(profiles).length ||
      (!candidate.changes.length && settings.enabled === enabled)
    )
      return { applied: false, profiles, skippedRoles, settings };
    const patch = { enabled, dispatchProfiles: profiles };
    if (candidate.source === 'undo') {
      library.lastAppliedId = library.undo?.lastAppliedId;
      delete library.undo;
    } else {
      library.undo = {
        enabled: settings.enabled,
        profiles: snapshot(settings.dispatchProfiles),
        after: activeVersion(mergeExperimentalSettings(settings, patch)),
        lastAppliedId: library.lastAppliedId,
      };
      library.lastAppliedId = candidate.source === 'preview' ? undefined : candidate.id;
    }
    const saved = await store.updateExperimentalSettings(patch, {
      expected: list.version,
      library,
    });
    host.notifyWorkspaceChange();
    return { applied: true, profiles, skippedRoles, settings: saved };
  });

  api.post('/matters/dispatch-presets/custom', async (req) => {
    assertAdmin(req);
    const body = customInput.safeParse(req.body);
    if (!body.success) throw new PierError('invalid_request', '自定义搭配参数无效。', 400);
    const { action, id, name, version } = body.data;
    const { settings, library } = await readState();
    if (version !== fingerprint(settings, library)) throw stalePreview();
    const existing = library.custom.find((x) => x.id === id);
    if (action !== 'save' && !existing)
      throw new PierError('preset_not_found', '自定义搭配不存在。', 404);
    if (action !== 'delete') {
      if (!name) throw new PierError('invalid_request', '请输入搭配名称。', 400);
      if (library.custom.some((x) => x.name === name && (action === 'save' || x !== existing)))
        throw new PierError('preset_name_taken', '已有同名搭配，请换一个名称。', 409);
    }
    let resultId = id;
    if (action === 'save') {
      if (library.custom.length >= 32)
        throw new PierError('preset_limit', '最多可保存 32 个自定义搭配。', 409);
      resultId = 'custom:' + randomUUID();
      library.custom.push({
        id: resultId,
        name: name!,
        profiles: snapshot(settings.dispatchProfiles),
      });
    } else if (action === 'rename') existing!.name = name!;
    else library.custom = library.custom.filter((x) => x.id !== id);
    await store.updateExperimentalSettings({}, { expected: version, library });
    host.notifyWorkspaceChange();
    return { id: resultId, action };
  });
}
