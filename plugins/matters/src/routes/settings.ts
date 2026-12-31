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
  type PresetPreview,
  type PreviewInput,
} from '../dispatch-presets.ts';
import {
  activeVersion,
  fingerprint,
  snapshot,
  stalePreview,
  type PresetLibrary,
} from '../preset-store.ts';
import { mergeExperimentalSettings } from '../store-logic.ts';
import { DEFAULT_ROLE_PROMPTS } from '../prompts.ts';
import type { FastifyInstance } from 'fastify';
import { PierError } from '@ai-pier/core';
import {
  experimentalSettingsPatch,
  experimentalSettingsSchema,
  type MatterExperimentalSettings,
} from '../model.ts';
import type { MatterRouteContext } from './context.ts';

const providerQuery = z
  .string()
  .transform((raw) => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  })
  .pipe(providerChoices)
  .optional();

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
    const query = listQuery.extend({ providers: providerQuery }).safeParse(req.query);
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
        providers: providerQuery,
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

  function prepareApply(
    settings: MatterExperimentalSettings,
    library: PresetLibrary,
    candidate: PresetPreview,
    token: string,
    id = candidate.source === 'custom' || candidate.source === 'official'
      ? candidate.id
      : undefined,
  ) {
    if (candidate.token !== token) throw stalePreview();
    if (candidate.status !== 'ready')
      throw new PierError(
        'preset_unavailable',
        candidate.issues.find((x) => x.blocking)!.message,
        409,
      );
    const { enabled, profiles } = candidate;
    if (!Object.keys(profiles).length) return;
    if (!candidate.changes.length && settings.enabled === enabled) {
      // A different name can select the same settings without consuming undo.
      if (!id || candidate.skippedRoles.length || id === library.lastAppliedId) return;
      library.lastAppliedId = id;
      return {};
    }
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
      library.lastAppliedId = id;
    }
    return patch;
  }

  api.post('/matters/dispatch-presets/apply', async (req) => {
    assertAdmin(req);
    const body = applyInput.safeParse(req.body);
    if (!body.success)
      throw new PierError('invalid_request', '应用搭配需要预览令牌和明确确认。', 400);
    const { settings, library, list, candidate } = await preview(req, body.data);
    const { profiles, skippedRoles } = candidate;
    const patch = prepareApply(settings, library, candidate, body.data.token);
    if (!patch) return { applied: false, profiles, skippedRoles, settings };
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
    const { action, version, description, token, deviceId, id: requestedId } = body.data;
    const { settings, library } = await readState();
    if (version !== fingerprint(settings, library)) throw stalePreview();
    const existing =
      action === 'save' ? undefined : library.custom.find((x) => x.id === requestedId);
    if (action !== 'save' && !existing)
      throw new PierError('preset_not_found', '自定义搭配不存在。', 404);
    const id = existing?.id ?? 'custom:' + randomUUID();
    let patch: Partial<MatterExperimentalSettings> = {};
    if (action === 'delete') {
      library.custom = library.custom.filter((x) => x.id !== id);
    } else {
      const name = body.data.name ?? (action === 'update' ? existing?.name : undefined);
      if (!name) throw new PierError('invalid_request', '请输入搭配名称。', 400);
      if (library.custom.some((x) => x.name === name && x !== existing))
        throw new PierError('preset_name_taken', '已有同名搭配，请换一个名称。', 409);
      if (!existing && library.custom.length >= 32)
        throw new PierError('preset_limit', '最多可保存 32 个自定义搭配。', 409);
      const profiles = snapshot(
        body.data.profiles ?? existing?.profiles ?? settings.dispatchProfiles,
      );
      if (token) {
        // Validate the exact snapshot against the same library version seen by the editor.
        const list = await previewPresets(host, req, settings, library, { profiles, deviceId });
        patch = prepareApply(settings, library, list.presets[0]!, token, id) ?? {};
      }
      const preset = {
        id,
        name,
        profiles,
        description: (description ?? existing?.description) || undefined,
      };
      if (existing) Object.assign(existing, preset);
      else library.custom.push(preset);
    }
    const saved = await store.updateExperimentalSettings(patch, { expected: version, library });
    host.notifyWorkspaceChange();
    return { id, action, settings: token ? saved : undefined };
  });
}
