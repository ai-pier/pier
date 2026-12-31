import { z } from 'zod';
import {
  agentIdPattern,
  assertEffortAllowedInCatalog,
  providerIdPattern,
  findReplyModel,
  nativeProviderId,
  PierError,
  type CreateCatalogSnapshot,
  type ReplyModels,
} from '@ai-pier/core';
import {
  resolveQuotaViewForChannel,
  isQuotaWindowExhausted,
  quotaWindowMatchesModel,
} from '@ai-pier/core/routing';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { profileRoles, type MatterExperimentalSettings, type ProfileRole } from './model.ts';
import { activeVersion, fingerprint, type PresetLibrary, type Profiles } from './preset-store.ts';

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const modelId = z.string().trim().min(1).max(128);
const profile = z.strictObject({
  agent: z.string().regex(agentIdPattern).optional(),
  provider: z.string().regex(providerIdPattern).optional(),
  model: modelId.optional(),
  effort: z.string().trim().min(1).max(32).optional(),
});
const role = z.enum(profileRoles);
const definition = z.strictObject({
  id: slug,
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).optional(),
  tier: z.enum(['flagship', 'balanced', 'value', 'single']).optional(),
  referenceUrl: z
    .url({ protocol: /^https$/ })
    .max(1024)
    .optional(),
  referenceDate: z.iso.date().optional(),
  profiles: z.partialRecord(
    role,
    profile.extend({ modelSuffix: modelId.optional() }).refine((p) => !(p.model && p.modelSuffix)),
  ),
});
type Definition = Omit<z.infer<typeof definition>, 'profiles'> & {
  source: 'official' | 'extension' | 'custom' | 'preview' | 'undo';
  profiles: Partial<Record<ProfileRole, NonNullable<Profiles['work']> & { modelSuffix?: string }>>;
  enabled?: boolean;
};
const deviceId = z.string().trim().min(1).max(128).optional();
export const listQuery = z.strictObject({ deviceId });
export const previewInput = z.strictObject({
  deviceId,
  id: z.string().min(1).max(256).optional(),
  profiles: z.partialRecord(role, profile).optional(),
  preserveExisting: z.boolean().optional(),
});
export const namedPreview = previewInput.omit({ profiles: true }).required({ id: true });
export const applyInput = previewInput.extend({
  token: z.string().length(64),
  confirm: z.literal(true),
});
export type PreviewInput = z.infer<typeof previewInput>;
export const customInput = z.strictObject({
  action: z.enum(['save', 'rename', 'delete']),
  id: z.string().max(256).optional(),
  name: z.string().trim().min(1).max(64).optional(),
  version: z.string().length(64),
});
export type CustomInput = z.infer<typeof customInput>;
type Issue = { role: ProfileRole; message: string; messageEn: string; blocking: boolean };
export interface PresetPreview extends Omit<Definition, 'profiles'> {
  deviceId: string;
  token: string;
  profiles: Profiles;
  changes: ProfileRole[];
  skippedRoles: ProfileRole[];
  status: 'ready' | 'partial' | 'unavailable';
  issues: Issue[];
  enabled: boolean;
}
export interface PresetList {
  deviceId: string;
  version: string;
  current: Profiles;
  enabled: boolean;
  pilotEnabled: boolean;
  presets: PresetPreview[];
  undo?: PresetPreview;
}
const codex = (effort: string) => ({ agent: 'codex', provider: nativeProviderId, effort });
const claude = (model: string, effort: string) => ({
  agent: 'claude',
  provider: nativeProviderId,
  model,
  effort,
});
function official(
  tier: NonNullable<Definition['tier']>,
  name: string,
  description: string,
  decision: Profiles['work'],
  work: Profiles['work'],
  light: Profiles['work'],
): Definition {
  return {
    id: 'official:' + tier,
    source: 'official',
    tier,
    name,
    description,
    profiles: {
      coordinator: decision,
      plan: decision,
      architecture: decision,
      review: decision,
      debug: work,
      work,
      general: work,
      fast: light,
      triage: light,
      visual: decision,
    },
  };
}
function definitions(host: PierPluginServerHost, library: PresetLibrary): Definition[] {
  const defs: Definition[] = [
    official(
      'flagship',
      '强推理旗舰',
      '复杂设计与攻坚。Codex 深度推理，Claude Opus 执行。',
      codex('xhigh'),
      claude('opus', 'high'),
      claude('sonnet', 'medium'),
    ),
    official(
      'balanced',
      '均衡主力',
      '日常开发。Codex 把关，Sonnet 执行，Haiku 分诊。',
      codex('high'),
      claude('sonnet', 'medium'),
      claude('haiku', 'low'),
    ),
    official(
      'value',
      '省额度',
      '高频轻任务。Sonnet 负责规划与审查，Haiku 负责执行。',
      claude('sonnet', 'medium'),
      claude('haiku', 'low'),
      claude('haiku', 'low'),
    ),
    official(
      'single',
      '单运行时极简',
      '只使用 Codex 原生通道，按任务调整思考强度。',
      codex('high'),
      codex('medium'),
      codex('low'),
    ),
  ];
  for (const { pluginId, value } of host.readContributions?.('matters.dispatchPresets') ?? []) {
    if (!Array.isArray(value)) continue;
    for (const item of value.slice(0, 24)) {
      const parsed = definition.safeParse(item);
      if (!parsed.success || !Object.keys(parsed.data.profiles).length) continue;
      const id = 'extension:' + pluginId + ':' + parsed.data.id;
      if (!defs.some((d) => d.id === id)) defs.push({ ...parsed.data, id, source: 'extension' });
    }
  }
  return [...defs, ...library.custom.map((d) => ({ ...d, source: 'custom' as const }))];
}

function checkCatalog(host: PierPluginServerHost, request: unknown, device?: string) {
  const subject = host.captureSubject(request);
  if (!subject) throw new PierError('forbidden', '需要工作区管理员身份。', 403);
  const origin = host.getMcpCaller?.(request) ? 'automation' : 'human';
  const get = <T>(path: string, params: Record<string, string> = {}) => {
    const query = new URLSearchParams(params);
    if (device) query.set('deviceId', device);
    return host.requestAs<T>(subject, {
      method: 'GET',
      origin,
      url: '/api/' + path + (query.size ? '?' + query : ''),
    });
  };
  const cache = new Map<string, Promise<ReplyModels | undefined>>();
  return {
    catalog: get<CreateCatalogSnapshot>('create/catalog'),
    models(agent: string, provider: string) {
      const key = agent + ':' + provider;
      if (!cache.has(key))
        cache.set(
          key,
          get<ReplyModels>('sources/' + encodeURIComponent(agent) + '/create-models', {
            provider,
          }).catch(() => undefined),
        );
      return cache.get(key)!;
    },
  };
}

export async function previewPresets(
  host: PierPluginServerHost,
  request: unknown,
  settings: MatterExperimentalSettings,
  library: PresetLibrary,
  input: PreviewInput,
  listing = false,
): Promise<PresetList> {
  if (
    !listing &&
    (!!input.id === !!input.profiles || (input.profiles && !Object.keys(input.profiles).length))
  )
    throw new PierError('invalid_request', '请提供一个搭配 ID 或一组角色配置。', 400);
  const version = fingerprint(settings, library);
  let defs: Definition[] = input.profiles
    ? [{ source: 'preview', id: 'preview', name: '预览', profiles: input.profiles }]
    : definitions(host, library);
  if (library.undo?.after === activeVersion(settings))
    defs.push({
      id: 'undo',
      source: 'undo',
      name: '撤销上次切换',
      enabled: library.undo.enabled,
      profiles: library.undo.profiles,
    });
  if (!listing) defs = defs.filter((d) => d.id === (input.id ?? 'preview'));
  if (!defs.length)
    throw new PierError('preset_not_found', '找不到搭配或已无法撤销，请刷新。', 404);
  const reader = checkCatalog(host, request, input.deviceId);
  const catalog = await reader.catalog;
  const remote =
    !!input.deviceId &&
    !(await host.listDevices()).some((d) => d.id === catalog.deviceId && d.local);
  const overview = (await host.readQuotaOverview?.({ request, deviceId: catalog.deviceId }))?.find(
    (item) => item.deviceId === catalog.deviceId,
  );
  const now = Date.now();
  const current = settings.dispatchProfiles;
  const results = await Promise.all(
    defs.map(async (def): Promise<PresetPreview> => {
      const profiles: Profiles = {};
      const skippedRoles: ProfileRole[] = [];
      const enabled = def.enabled ?? true;
      const issues: Issue[] = [];
      for (const role of profileRoles) {
        const spec = def.profiles[role];
        if (!spec) continue;
        if (input.preserveExisting && current[role] && def.source !== 'undo') {
          skippedRoles.push(role);
          continue;
        }
        const { modelSuffix, ...p } = spec;
        profiles[role] = p;
        if (modelSuffix) p.model = modelSuffix;
        if (!enabled || !Object.keys(spec).length) continue;
        function issue(message: string, messageEn: string, blocking = true) {
          issues.push({ role, message, messageEn, blocking });
        }
        if (
          p.provider &&
          !catalog.channels.some((c) => c.providerId === p.provider && c.canCreate)
        ) {
          issue(
            '未找到可用通道 ' + p.provider + '，请检查设备和通道配置。',
            'Check the device and provider settings for ' + p.provider + '.',
          );
          continue;
        }
        let agent = p.agent;
        if (!agent) {
          const possible = new Set(
            catalog.channels
              .filter((c) => c.canCreate && (!p.provider || c.providerId === p.provider))
              .map((c) => c.agent),
          );
          if (possible.size !== 1) {
            issue(
              '无法唯一确定目标运行时，请先为此角色指定运行时。',
              'Select a runtime for this role. No unique match was found.',
            );
            continue;
          }
          agent = [...possible][0]!;
          issue(
            '未指定运行时，已按设备上唯一匹配的 ' + agent + ' 检查。',
            'No runtime selected. Checked against the only match on this device, ' + agent + '.',
            !!modelSuffix,
          );
        }
        const runtime = catalog.runtimes.find((r) => r.id === agent && r.canCreate);
        if (!runtime) {
          issue('请安装并启用运行时 ' + agent + '。', 'Install and enable ' + agent + '.');
          continue;
        }
        if (!p.provider)
          issue(
            '通道随派发环境决定，请核实默认通道。',
            'Check the default provider used for dispatch.',
            !!modelSuffix,
          );
        const channel = catalog.channels.find(
          (x) =>
            x.agent === agent &&
            (p.provider ? x.providerId === p.provider : x.isDefaultGateway) &&
            x.canCreate,
        );
        const providerId = p.provider ?? channel?.providerId ?? nativeProviderId;
        const provider = catalog.providers.find((x) => x.id === providerId);
        if (!channel) {
          issue(
            '请配置与 ' + agent + ' 兼容的通道 ' + providerId + '。',
            'Configure ' + providerId + ' for ' + agent + '.',
          );
          continue;
        }
        if (channel.exhaustion) {
          issue(
            providerId + ' 额度已耗尽，请等待恢复。',
            providerId + ' quota exhausted. Wait for it to reset.',
          );
          continue;
        }
        if (
          channel.mode === 'proxy' &&
          !provider?.hasCredentials &&
          (provider?.source !== 'extension' || provider.requiresCredentials)
        ) {
          issue(
            '请先登录或配置 ' + providerId + ' 的凭据。',
            'Sign in or configure credentials for ' + providerId + '.',
          );
          continue;
        }
        const quota = resolveQuotaViewForChannel(overview?.views ?? [], {
          deviceId: catalog.deviceId,
          sourceBindingId: runtime.sourceBindingId,
          agent: agent,
          provider: providerId,
        });
        const view = quota.kind === 'matched' ? quota.view : undefined;
        if (view?.current.kind === 'unavailable' && view.current.reason === 'auth-required') {
          issue(
            '请重新登录 ' + agent + ' · ' + providerId + '。',
            'Sign back in to ' + agent + ' · ' + providerId + '.',
          );
          continue;
        }
        const verified =
          view?.connectivity === 'online' &&
          view.freshness === 'fresh' &&
          view.current.kind === 'available' &&
          view.target.accountGeneration.trim()
            ? view.current.snapshot
            : undefined;
        if (channel.mode === 'native' && !verified)
          issue(
            '请确认 ' + agent + ' 原生账号已登录。',
            'Confirm you are signed in to ' + agent + ' with the native account.',
            false,
          );
        if (remote && !verified)
          issue(
            '目标设备的剩余额度未核实，请确认后切换。',
            'Check the remaining quota on the target device before switching.',
            false,
          );
        const catalogModels = await reader.models(agent, providerId);
        if (!catalogModels?.models.length) {
          issue(
            '未取得模型目录，请检查登录和通道连接。',
            'Model catalog unavailable. Check your sign-in and provider connection.',
            !!(modelSuffix || p.model || p.effort || role === 'visual'),
          );
          continue;
        }
        const models = catalogModels.models;
        if (modelSuffix) {
          const matches = models.filter(
            (m) => m.id === modelSuffix || m.id.endsWith('/' + modelSuffix),
          );
          if (matches.length !== 1) {
            issue(
              '请检查模型 ' + modelSuffix + '，目录中需要唯一匹配。',
              'The catalog needs exactly one match for ' + modelSuffix + '.',
            );
            continue;
          }
          p.model = matches[0]!.id;
        }
        if (p.model && p.model.length > 128) {
          issue(
            '通道模型 ID 超出派发支持的长度。',
            'The model ID exceeds the dispatch length limit.',
          );
          continue;
        }
        const defaultId =
          channel.defaultModel ??
          catalogModels.current?.model ??
          models.find((m) => m.isDefault)?.id;
        const selectFirst = def.source === 'official' && !p.model && !defaultId;
        const model = findReplyModel(
          models,
          p.model ?? defaultId ?? (selectFirst || models.length === 1 ? models[0]?.id : undefined),
        );
        if (selectFirst && models.length > 1)
          issue(
            agent + ' 未声明默认模型，请确认目录首项 ' + model?.id + '。',
            agent + ' has no default model. Confirm the first catalog entry, ' + model?.id + '.',
            false,
          );
        if (p.model && !model) {
          issue(
            '通道中未找到模型 ' + p.model + '。',
            'This provider has no model named ' + p.model + '.',
          );
          continue;
        }
        if (model && !p.model && def.source === 'official') p.model = model.id;
        if (
          verified?.windows.some(
            (w) =>
              (w.modelMatch.kind === 'all' || (model && quotaWindowMatchesModel(w, model))) &&
              isQuotaWindowExhausted(w, now),
          )
        ) {
          issue(
            providerId + ' 的模型额度已耗尽，请等待恢复。',
            providerId + ' model quota exhausted. Wait for it to reset.',
          );
          continue;
        }
        if (
          (p.model && catalogModels.controls?.model === false) ||
          (p.effort && catalogModels.controls?.effort === false)
        ) {
          issue(
            '目标通道不支持指定模型或思考强度。',
            'This provider does not allow model or effort selection.',
          );
          continue;
        }
        if (p.effort) {
          try {
            assertEffortAllowedInCatalog(catalogModels, p, defaultId);
          } catch {
            issue(
              '当前模型不支持思考强度 ' + p.effort + '。',
              'This model does not support effort level ' + p.effort + '.',
            );
            continue;
          }
        }
        if (!model)
          issue(
            '沿用运行时模型，实际能力需在派发时确认。',
            'The runtime selects the model. Check its capabilities when dispatching.',
            false,
          );
        if (role === 'visual' && model?.acceptsImages !== true) {
          const blocked =
            model?.acceptsImages === false || models.every((m) => m.acceptsImages === false);
          issue(
            blocked ? '视觉分析需要支持图片输入的模型。' : '请确认视觉模型支持图片输入。',
            blocked ? 'Visual analysis requires image input.' : 'Confirm the model accepts images.',
            blocked,
          );
        }
      }
      const roles = profileRoles.filter((r) => profiles[r]);
      const changes = roles.filter((r) => {
        const a = current[r],
          b = profiles[r];
        return (
          a?.agent !== b?.agent ||
          a?.provider !== b?.provider ||
          a?.model !== b?.model ||
          a?.effort !== b?.effort
        );
      });
      const blocked = new Set(issues.filter((x) => x.blocking).map((x) => x.role)).size;
      const status = blocked ? (blocked === roles.length ? 'unavailable' : 'partial') : 'ready';
      const token = fingerprint(
        version,
        catalog.deviceId,
        def.id,
        enabled,
        profiles,
        issues,
        skippedRoles,
      );
      return {
        ...def,
        deviceId: catalog.deviceId,
        profiles,
        enabled,
        changes,
        skippedRoles,
        status,
        issues,
        token,
      };
    }),
  );
  return {
    deviceId: catalog.deviceId,
    version,
    enabled: settings.enabled,
    pilotEnabled: settings.autoGroupEnabled,
    current,
    presets: results.filter((x) => x.source !== 'undo'),
    undo: results.find((x) => x.source === 'undo'),
  };
}
