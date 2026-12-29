import { InvalidArgumentError } from 'commander';
import {
  agentIdPattern,
  nativeProviderId,
  providerIdPattern,
  type ChannelQuotaExhaustion,
  type CreateCatalogChannel,
  type CreateCatalogSnapshot,
  type ReplyModel,
  type ReplyModels,
} from '@ai-pier/core';
import { PierClientError } from '@ai-pier/sdk';
import type { CliContext } from './cli.ts';

function isExhaustionActive(
  exhaustion: ChannelQuotaExhaustion | undefined,
  nowMs = Date.now(),
): boolean {
  if (!exhaustion) return false;
  const expiresMs = Date.parse(exhaustion.expiresAt);
  if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return false;
  if (exhaustion.resetsAt) {
    const resetMs = Date.parse(exhaustion.resetsAt);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return false;
  }
  return true;
}

function resolveChannelExhaustion(
  catalog: CreateCatalogSnapshot | undefined,
  agent: string,
  requestedProvider?: string,
): {
  provider: string;
  exhausted: boolean;
  resetsAt?: string;
  exhaustion?: ChannelQuotaExhaustion;
} {
  if (!catalog) {
    return {
      provider: requestedProvider ?? nativeProviderId,
      exhausted: false,
    };
  }
  const matchingChannel: CreateCatalogChannel | undefined = requestedProvider
    ? catalog.channels.find((ch) => ch.agent === agent && ch.providerId === requestedProvider)
    : (catalog.channels.find((ch) => ch.agent === agent && ch.isDefaultGateway) ??
      catalog.channels.find((ch) => ch.agent === agent && ch.providerId === nativeProviderId));
  const provider = requestedProvider ?? matchingChannel?.providerId ?? nativeProviderId;
  const exhaustion =
    matchingChannel?.exhaustion ??
    catalog.exhaustions.find((item) => item.agent === agent && item.providerId === provider);
  const exhausted = isExhaustionActive(exhaustion);
  return {
    provider,
    exhausted,
    ...(exhaustion?.resetsAt && { resetsAt: exhaustion.resetsAt }),
    ...(exhaustion && { exhaustion }),
  };
}

function formatEffortTag(model: ReplyModel, effortId: string): string {
  const isDefault = model.defaultEffort === effortId;
  const kind = model.effortKinds?.[effortId];
  const kindSuffix = kind && kind !== 'standard' ? `/${kind}` : '';
  return `${effortId}${isDefault ? '*' : ''}${kindSuffix}`;
}

function formatModelsListLines(models: readonly ReplyModel[]): string[] {
  if (models.length === 0) return ['  (no models reported)'];
  const lines: string[] = [];
  for (const model of models) {
    const defMark = model.isDefault ? ' [default]' : '';
    const display = model.name && model.name !== model.id ? ` (${model.name})` : '';
    const efforts =
      model.efforts.length > 0
        ? ` efforts=[${model.efforts.map((e) => formatEffortTag(model, e.id)).join(', ')}]`
        : ' efforts=[]';
    const serviceTiers = model.serviceTiers?.length
      ? ` serviceTiers=[${model.serviceTiers
          .map((t) => `${t.id}${model.defaultServiceTier === t.id ? '*' : ''}`)
          .join(', ')}]`
      : '';
    const aliases = model.aliases?.length ? ` aliases=[${model.aliases.join(', ')}]` : '';
    const images = model.acceptsImages === false ? ' images=no' : '';
    lines.push(`  - ${model.id}${display}${defMark}${efforts}${serviceTiers}${aliases}${images}`);
  }
  return lines;
}

function formatReplyModelsText(
  header: string,
  catalog: ReplyModels,
  status?: { exhausted?: boolean; resetsAt?: string; exhaustionUnavailable?: string },
): string {
  const exhaustionBadge = status?.exhausted
    ? ` [EXHAUSTED${status.resetsAt ? ` resetsAt=${status.resetsAt}` : ''}]`
    : '';
  const lines = [`Models for ${header}${exhaustionBadge}:`];
  if (status?.exhaustionUnavailable) {
    lines.push(`  quota-status: unavailable (${status.exhaustionUnavailable})`);
  }
  if (catalog.current) {
    const bits = [
      catalog.current.provider ? `provider=${catalog.current.provider}` : undefined,
      catalog.current.model ? `model=${catalog.current.model}` : undefined,
      catalog.current.effort ? `effort=${catalog.current.effort}` : undefined,
      catalog.current.serviceTier ? `serviceTier=${catalog.current.serviceTier}` : undefined,
      catalog.current.permissionMode ? `permission=${catalog.current.permissionMode}` : undefined,
    ].filter(Boolean);
    if (bits.length) lines.push(`  current: ${bits.join(' ')}`);
  }
  if (catalog.controls) {
    const tierPart =
      catalog.controls.serviceTier !== undefined
        ? ` serviceTier=${catalog.controls.serviceTier}`
        : '';
    lines.push(
      `  controls: model=${catalog.controls.model} effort=${catalog.controls.effort}${tierPart}`,
    );
  }
  lines.push(...formatModelsListLines(catalog.models));
  return lines.join('\n');
}

function formatCreateCatalogText(snapshot: CreateCatalogSnapshot): string {
  if (snapshot.channels.length === 0) {
    return `No create-capable runtimes available on device ${snapshot.deviceId}.`;
  }
  const lines = [`Create channels on device ${snapshot.deviceId} (${snapshot.channels.length}):`];
  for (const ch of snapshot.channels) {
    const exhausted = isExhaustionActive(ch.exhaustion);
    const defaultMark = ch.isDefaultGateway ? ' [default]' : '';
    const modelHint = ch.defaultModel ? ` defaultModel=${ch.defaultModel}` : '';
    const statusMark = exhausted
      ? ` [EXHAUSTED${ch.exhaustion?.resetsAt ? ` resetsAt=${ch.exhaustion.resetsAt}` : ''}]`
      : '';
    lines.push(
      `  - ${ch.agent} / ${ch.providerId} (${ch.mode})${defaultMark}${modelHint}${statusMark}`,
    );
  }
  return lines.join('\n');
}

export function registerModelsCommands(cli: CliContext): void {
  const { program, client, output } = cli;

  program
    .command('models [agent]')
    .description(
      '查询运行时/通道或指定会话的可用模型、思考深度（efforts）与配额耗尽状态（exhausted/resetsAt）',
    )
    .option('--session <sessionId>', '查询指定会话当前可用的模型与思考深度')
    .option('--provider <providerId>', '限定模型通道 ID（native 或已配置的代理网关 ID）')
    .option('--cwd <dir>', '可选工作目录（配合 [agent] 查询目录敏感模型目录）')
    .option('--device <deviceId>', '可选目标设备 ID')
    .option('--refresh', '跳过缓存强制重新拉取上游模型目录')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (
        agent: string | undefined,
        opts: {
          session?: string;
          provider?: string;
          cwd?: string;
          device?: string;
          refresh?: boolean;
          json?: boolean;
        },
      ) => {
        if (agent && opts.session) {
          throw new InvalidArgumentError('不能同时指定 [agent] 与 --session');
        }
        if (opts.session && (opts.provider || opts.cwd || opts.device)) {
          throw new InvalidArgumentError('--session 不能与 --provider、--cwd 或 --device 同时使用');
        }
        if (agent && !agentIdPattern.test(agent)) {
          throw new InvalidArgumentError('无效的运行时 ID');
        }
        if (opts.provider && !providerIdPattern.test(opts.provider)) {
          throw new InvalidArgumentError('无效的通道 ID');
        }

        const api = client();
        const refresh = Boolean(opts.refresh);

        if (opts.session) {
          const sessionId = opts.session.trim();
          if (!sessionId) throw new InvalidArgumentError('--session 不能为空');
          const result = await api.replyModels(sessionId, { refresh });
          const payload = { sessionId, ...result };
          if (opts.json) output(payload);
          else console.log(formatReplyModelsText(`session ${sessionId}`, result));
          return;
        }

        const readCatalogSafe = async (): Promise<{
          catalog?: CreateCatalogSnapshot;
          unavailableCode?: string;
        }> => {
          try {
            return { catalog: await api.createCatalog({ deviceId: opts.device }) };
          } catch (error) {
            if (error instanceof PierClientError && error.status === 403) {
              return { unavailableCode: error.code };
            }
            throw error;
          }
        };

        if (agent) {
          const [modelsResult, catalogInfo] = await Promise.all([
            api.createModels(agent, opts.cwd, {
              provider: opts.provider,
              deviceId: opts.device,
              refresh,
            }),
            readCatalogSafe(),
          ]);
          const status = resolveChannelExhaustion(catalogInfo.catalog, agent, opts.provider);
          const payload = {
            agent,
            provider: status.provider,
            exhausted: status.exhausted,
            ...(status.resetsAt && { resetsAt: status.resetsAt }),
            ...(status.exhaustion && { exhaustion: status.exhaustion }),
            ...(catalogInfo.unavailableCode && {
              exhaustionUnavailable: catalogInfo.unavailableCode,
            }),
            ...modelsResult,
          };
          if (opts.json) output(payload);
          else
            console.log(
              formatReplyModelsText(`${agent} (provider=${status.provider})`, modelsResult, {
                exhausted: status.exhausted,
                resetsAt: status.resetsAt,
                exhaustionUnavailable: catalogInfo.unavailableCode,
              }),
            );
          return;
        }

        if (opts.provider) {
          const [modelsResult, catalogInfo] = await Promise.all([
            api.providerModels(opts.provider, { deviceId: opts.device, refresh }),
            readCatalogSafe(),
          ]);
          const matchedExhaustions = (catalogInfo.catalog?.exhaustions ?? []).filter(
            (item) => item.providerId === opts.provider && isExhaustionActive(item),
          );
          const exhausted = matchedExhaustions.length > 0;
          const resetsAt = matchedExhaustions.find((item) => item.resetsAt)?.resetsAt;
          const payload = {
            provider: opts.provider,
            exhausted,
            ...(resetsAt && { resetsAt }),
            ...(matchedExhaustions.length > 0 && { exhaustions: matchedExhaustions }),
            ...(catalogInfo.unavailableCode && {
              exhaustionUnavailable: catalogInfo.unavailableCode,
            }),
            ...modelsResult,
          };
          if (opts.json) output(payload);
          else
            console.log(
              formatReplyModelsText(`provider ${opts.provider}`, modelsResult, {
                exhausted,
                resetsAt,
                exhaustionUnavailable: catalogInfo.unavailableCode,
              }),
            );
          return;
        }

        const snapshot = await api.createCatalog({ deviceId: opts.device });
        const channels = snapshot.channels.map((ch) => {
          const exhausted = isExhaustionActive(ch.exhaustion);
          return {
            ...ch,
            exhausted,
            ...(ch.exhaustion?.resetsAt && { resetsAt: ch.exhaustion.resetsAt }),
          };
        });
        const payload = {
          deviceId: snapshot.deviceId,
          defaults: snapshot.defaults,
          exhaustions: snapshot.exhaustions,
          channels,
        };
        if (opts.json) output(payload);
        else console.log(formatCreateCatalogText(snapshot));
      },
    );
}
