import { z } from 'zod';
import {
  agentIdPattern,
  assertEffortAllowedInCatalog,
  providerIdPattern,
  findReplyModel,
  type CreateCatalogChannel,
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

const modelId = z.string().trim().min(1).max(128);
const profile = z.strictObject({
  agent: z.string().regex(agentIdPattern).optional(),
  provider: z.string().regex(providerIdPattern).optional(),
  model: modelId.optional(),
  effort: z.string().trim().min(1).max(32).optional(),
});
const role = z.enum(profileRoles);
type Strategy = { agent: string; modelTier: 'flagship' | 'balanced' | 'fast'; effort: string };
type Definition = {
  id: string;
  name: string;
  description?: string;
  tier?: 'flagship' | 'balanced' | 'value' | 'single';
  source: 'official' | 'custom' | 'preview' | 'undo';
  profiles: Partial<
    Record<ProfileRole, NonNullable<Profiles['work']> & { modelTier?: Strategy['modelTier'] }>
  >;
  enabled?: boolean;
};
export const providerChoices = z.record(
  z.string().regex(agentIdPattern),
  z.string().regex(providerIdPattern),
);
const deviceId = z.string().trim().min(1).max(128).optional();
export const listQuery = z.strictObject({ deviceId });
export const previewInput = z.strictObject({
  deviceId,
  id: z.string().min(1).max(256).optional(),
  providers: providerChoices.optional(),
  profiles: z.partialRecord(role, profile).optional(),
  preserveExisting: z.boolean().optional(),
});
export const namedPreview = previewInput.omit({ profiles: true }).required({ id: true });
export const applyInput = previewInput.extend({
  token: z.string().length(64),
  confirm: z.literal(true),
});
export type PreviewInput = z.infer<typeof previewInput>;
export const customEdit = z.strictObject({
  action: z.enum(['save', 'update', 'rename', 'delete']),
  id: z.string().max(256).optional(),
  name: z.string().trim().min(1).max(64).optional(),
  description: z.string().trim().max(200).optional(),
  profiles: previewInput.shape.profiles,
  version: z.string().length(64),
});
export const customInput = customEdit
  .extend({
    deviceId,
    token: applyInput.shape.token.optional(),
    confirm: applyInput.shape.confirm.optional(),
  })
  .refine((input) => {
    if (input.action === 'save' || input.action === 'update')
      return Boolean(input.token) === Boolean(input.confirm);
    return (
      !input.profiles &&
      input.description === undefined &&
      !input.deviceId &&
      !input.token &&
      !input.confirm
    );
  });
export type CustomInput = z.infer<typeof customInput>;
type Issue = { role: ProfileRole; message: string; messageEn: string; blocking: boolean };
export interface PresetPreview extends Omit<Definition, 'profiles'> {
  deviceId: string;
  token: string;
  providers?: Record<string, string>;
  profiles: Profiles;
  changes: ProfileRole[];
  skippedRoles: ProfileRole[];
  status: 'ready' | 'partial' | 'unavailable';
  issues: Issue[];
  references: { url: string; date?: string }[];
  enabled: boolean;
}
export interface PresetList {
  deviceId: string;
  version: string;
  activeId?: string;
  current: Profiles;
  enabled: boolean;
  pilotEnabled: boolean;
  channels: (Pick<
    CreateCatalogChannel,
    | 'agent'
    | 'agentLabel'
    | 'providerId'
    | 'providerLabel'
    | 'mode'
    | 'isDefaultGateway'
    | 'defaultModel'
  > & { hasModelTiers: boolean })[];
  presets: PresetPreview[];
  undo?: PresetPreview;
}
function strategy(agent: string, modelTier: Strategy['modelTier'], effort: string): Strategy {
  return { agent, modelTier, effort };
}
function official(
  tier: NonNullable<Definition['tier']>,
  name: string,
  description: string,
  decision: Strategy,
  work: Strategy,
  light: Strategy,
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
function definitions(library: PresetLibrary): Definition[] {
  const fast = strategy('claude', 'fast', 'low');
  const balanced = strategy('claude', 'balanced', 'medium');
  return [
    official(
      'flagship',
      '强推理旗舰',
      '适合复杂架构和高风险改动，核心岗位优先使用旗舰模型。',
      strategy('codex', 'flagship', 'xhigh'),
      strategy('claude', 'flagship', 'high'),
      balanced,
    ),
    official(
      'balanced',
      '均衡主力',
      '日常开发用主力模型，关键决策和审查加深推理，分诊用快速档。',
      strategy('codex', 'balanced', 'high'),
      balanced,
      fast,
    ),
    official(
      'value',
      '性价比优先',
      '用均衡档把关规划与审查，快速档处理高频任务。',
      balanced,
      fast,
      fast,
    ),
    official(
      'single',
      '单运行时极简',
      '只需一套 Codex 工具，按岗位调整模型和思考强度。',
      strategy('codex', 'flagship', 'high'),
      strategy('codex', 'balanced', 'medium'),
      strategy('codex', 'fast', 'low'),
    ),
    ...library.custom.map((d) => ({ ...d, source: 'custom' as const })),
  ];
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
    : definitions(library);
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
  const officialDefs = defs.filter((d) => d.source === 'official');
  const agents = new Set(
    officialDefs.flatMap((d) => Object.values(d.profiles).map((p) => p.agent)),
  );
  if (
    input.providers &&
    (!officialDefs.length || Object.keys(input.providers).some((agent) => !agents.has(agent)))
  )
    throw new PierError('invalid_request', '仅可指定官方搭配所用运行时的通道。', 400);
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
  const channels = catalog.channels.filter((c) => c.canCreate);
  const providers = new Map(catalog.providers.map((p) => [p.id, p]));
  function channelState(c: CreateCatalogChannel) {
    const runtime = catalog.runtimes.find((r) => r.id === c.agent && r.canCreate);
    const provider = providers.get(c.providerId);
    const missingAuth =
      c.mode === 'proxy' &&
      (!provider ||
        (!provider.hasCredentials && Boolean(provider.requiresCredentials || provider.apiKeyEnv)));
    const quota =
      runtime &&
      resolveQuotaViewForChannel(overview?.views ?? [], {
        deviceId: catalog.deviceId,
        sourceBindingId: runtime.sourceBindingId,
        agent: c.agent,
        provider: c.providerId,
      });
    const view = quota?.kind === 'matched' ? quota.view : undefined;
    const login = view?.current.kind === 'unavailable' && view.current.reason === 'auth-required';
    const verified =
      view?.connectivity === 'online' &&
      view.freshness === 'fresh' &&
      view.current.kind === 'available' &&
      view.target.accountGeneration.trim()
        ? view.current.snapshot
        : undefined;
    const exhausted =
      c.exhaustion ||
      verified?.windows.some((w) => w.modelMatch.kind === 'all' && isQuotaWindowExhausted(w, now));
    return { missingAuth, login, verified, exhausted };
  }
  const states = new Map(channels.map((c) => [c, channelState(c)]));
  async function automatic(agent: string) {
    const existing = new Set(
      Object.values(current)
        .filter((p) => p.agent === agent && p.provider)
        .map((p) => p.provider),
    );
    if (existing.size) return existing.size === 1 ? [...existing][0] : undefined;
    const options = channels.filter((c) => c.agent === agent);
    const available = options.filter((c) => {
      const state = states.get(c)!;
      return !state.missingAuth && !state.login && !state.exhausted;
    });
    if (available.length === 1) return available[0]!.providerId;
    const preferred = available.find((c) => c.isDefaultGateway);
    if (!preferred) return;
    if ((await reader.models(agent, preferred.providerId))?.models.length)
      return preferred.providerId;
    // Only consider an unambiguous alternative. Never probe the entire provider list.
    if (available.length === 2) return available.find((c) => c !== preferred)!.providerId;
  }
  // Keep the applied identity independent of the channels being previewed.
  // Both projections share one catalog, quota snapshot and per-channel model cache.
  const requested = defs.map((def) => ({ def, choices: listing ? undefined : input.providers }));
  if (listing && input.providers) {
    for (const def of officialDefs) {
      const choices = Object.fromEntries(
        Object.entries(input.providers).filter(([agent]) =>
          Object.values(def.profiles).some((p) => p.agent === agent),
        ),
      );
      if (Object.keys(choices).length) requested.push({ def, choices });
    }
  }
  const results = await Promise.all(
    requested.map(async ({ def, choices }): Promise<PresetPreview> => {
      const profiles: Profiles = {};
      const skippedRoles: ProfileRole[] = [];
      const enabled = def.enabled ?? true;
      const issues: Issue[] = [];
      const references = new Map<string, string | undefined>();
      const warnings = new Set<string>();
      for (const role of profileRoles) {
        const spec = def.profiles[role];
        if (!spec) continue;
        if (input.preserveExisting && current[role] && def.source !== 'undo') {
          skippedRoles.push(role);
          continue;
        }
        const { modelTier, ...p } = spec;
        profiles[role] = p;
        if (!enabled || !Object.keys(spec).length) continue;
        function issue(message: string, messageEn: string, blocking = true) {
          if (!blocking) {
            const key = [p.agent, p.provider, message].join(':');
            if (warnings.has(key)) return;
            warnings.add(key);
          }
          issues.push({ role, message, messageEn, blocking });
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
            false,
          );
        }
        const runtime = catalog.runtimes.find((r) => r.id === agent && r.canCreate);
        if (!runtime) {
          issue('请安装并启用运行时 ' + agent + '。', 'Install and enable ' + agent + '.');
          continue;
        }
        const override = choices?.[agent];
        if (modelTier) {
          p.provider = override ?? (await automatic(agent));
          if (!p.provider) {
            issue(
              '请为 ' + agent + ' 明确选择可用通道。',
              'Choose an available provider for ' + agent + '.',
            );
            continue;
          }
        } else if (!p.provider)
          issue(
            '通道随派发环境决定，请核实默认通道。',
            'Check the default provider used for dispatch.',
            false,
          );
        const channel = channels.find(
          (x) =>
            x.agent === agent && (p.provider ? x.providerId === p.provider : x.isDefaultGateway),
        );
        if (!channel) {
          const target = agent + ' · ' + (p.provider ?? 'default');
          issue(
            target + ' 不可用，请检查设备和通道配置。',
            target + ' is unavailable. Check the device and provider settings.',
          );
          continue;
        }
        const providerId = channel.providerId;
        const { exhausted, missingAuth, login, verified } = states.get(channel)!;
        const target = agent + ' · ' + providerId;
        if (exhausted) {
          issue(
            target + ' 额度已耗尽，请等待恢复。',
            target + ' quota exhausted. Wait for it to reset.',
          );
          continue;
        }
        if (missingAuth || login) {
          issue(
            '请先登录或配置 ' + target + ' 的凭据。',
            'Sign in or configure credentials for ' + target + '.',
          );
          continue;
        }
        if (
          modelTier &&
          !override &&
          !channel.isDefaultGateway &&
          !Object.values(current).some((v) => v.agent === agent && v.provider === providerId)
        )
          issue(
            '请确认自动匹配的通道 ' + target + '。',
            'Confirm the matched provider ' + target + '.',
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
            !!(modelTier || p.model || p.effort || role === 'visual'),
          );
          continue;
        }
        const models = catalogModels.models;
        const defaultId =
          channel.defaultModel ??
          catalogModels.current?.model ??
          models.find((m) => m.isDefault)?.id;
        if (modelTier) {
          const mapping = providers.get(providerId)?.modelTiers?.[agent];
          const mapped = mapping?.[modelTier];
          if (mapped) {
            const matches = models.filter(
              (m) => m.id === mapped || m.aliases?.includes(mapped) || m.id.endsWith('/' + mapped),
            );
            if (matches.length !== 1) {
              issue(
                target + ' 的模型 ' + mapped + ' 需要在目录中唯一匹配。',
                target + ' needs exactly one catalog match for ' + mapped + '.',
              );
              continue;
            }
            p.model = matches[0]!.id;
            if (mapping.referenceUrl?.startsWith('https://'))
              references.set(mapping.referenceUrl, mapping.referenceDate);
          } else {
            p.model = defaultId ?? models[0]!.id;
            if (channel.mode !== 'native' || (!defaultId && models.length > 1))
              issue(
                target +
                  ' 未声明档位，使用' +
                  (defaultId ? '默认模型 ' : '目录首项 ') +
                  p.model +
                  '。',
                target +
                  ' has no tier mapping. Using ' +
                  (defaultId ? 'default model ' : 'first catalog model ') +
                  p.model +
                  '.',
                false,
              );
          }
        }
        if (p.model && p.model.length > 128) {
          issue(
            '通道模型 ID 超出派发支持的长度。',
            'The model ID exceeds the dispatch length limit.',
          );
          continue;
        }
        const model = findReplyModel(
          models,
          p.model ?? defaultId ?? (models.length === 1 ? models[0]?.id : undefined),
        );
        if (p.model && !model) {
          issue(
            '通道中未找到模型 ' + p.model + '。',
            'This provider has no model named ' + p.model + '.',
          );
          continue;
        }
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
        if (p.model && catalogModels.controls?.model === false) {
          issue('目标通道不支持指定模型。', 'This provider does not allow model selection.');
          continue;
        }
        if (p.effort) {
          try {
            assertEffortAllowedInCatalog(catalogModels, p, defaultId);
          } catch {
            if (!modelTier) {
              issue(
                '当前模型不支持思考强度 ' + p.effort + '。',
                'This model does not support effort level ' + p.effort + '.',
              );
              continue;
            }
            delete p.effort;
            issue(
              target + ' 部分档位不支持预设思考强度，派发时自动决定。',
              target + ' leaves unsupported effort levels to automatic selection at dispatch.',
              false,
            );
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
        Object.entries(choices ?? {}).sort(),
        [...references],
        enabled,
        profiles,
        issues,
        skippedRoles,
      );
      return {
        ...def,
        providers: choices,
        references: Array.from(references, ([url, date]) => ({ url, date })),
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
  const projected = results.slice(defs.length);
  const presets = results.slice(0, defs.length).filter((x) => x.source !== 'undo');
  // Saving a snapshot of manual or automatic routing must not activate it.
  const active =
    listing && settings.enabled
      ? presets.find((p) => p.id === library.lastAppliedId && !p.changes.length)
      : undefined;
  return {
    deviceId: catalog.deviceId,
    activeId: active?.id,
    version,
    enabled: settings.enabled,
    pilotEnabled: settings.autoGroupEnabled,
    current,
    channels: channels.map(
      ({ agent, agentLabel, providerId, providerLabel, mode, isDefaultGateway, defaultModel }) => ({
        agent,
        agentLabel,
        providerId,
        providerLabel,
        mode,
        isDefaultGateway,
        defaultModel,
        hasModelTiers: !!providers.get(providerId)?.modelTiers?.[agent],
      }),
    ),
    presets: presets.map((p) => projected.find((x) => x.id === p.id) ?? p),
    undo: results.find((x) => x.source === 'undo'),
  };
}
