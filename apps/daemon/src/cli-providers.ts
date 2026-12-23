import { InvalidArgumentError, Option } from 'commander';
import {
  agentIdPattern,
  nativeProviderId,
  providerIdPattern,
  providerWireApis,
  type ProviderDefaults,
  type ProviderProfile,
  type ProviderWireApi,
} from '@ai-pier/core';
import { builtinRuntimeAliases } from './runtime-aliases.ts';
import { isLocalDaemonReachable, readLiveDaemonPid } from './daemon-probe.ts';

import type { CliContext } from './cli.ts';
import { parseJsonOptions } from './cli-options.ts';

function isLoopbackBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  return (
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '0.0.0.0' ||
    hostname.endsWith('.localhost') ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname)
  );
}

/**
 * Returns a gentle non-blocking warning when a newly selected default proxy provider
 * needs credentials that are currently missing, while avoiding false positives on
 * keyless local gateways and unauthenticated extensions.
 */
export function buildMissingCredentialsWarning(profile: ProviderProfile): string | undefined {
  if (profile.mode !== 'proxy' || profile.hasCredentials) return undefined;
  if (profile.source === 'extension') {
    if (!profile.requiresCredentials) return undefined;
    return `提示：默认通道「${profile.id}」尚未配置凭据，建议随后通过对应扩展配置或安装向导设置 API Key。`;
  }
  if (profile.apiKeyEnv) {
    return `提示：默认通道「${profile.id}」尚未配置凭据（环境变量 ${profile.apiKeyEnv} 未设置或为空），请先导出该环境变量，或运行 pier provider add ${profile.id} ... --api-key ... / 通过安装向导配置。`;
  }
  if (isLoopbackBaseUrl(profile.baseUrl)) return undefined;
  return `提示：默认通道「${profile.id}」尚未配置凭据，建议随后运行 pier provider add ${profile.id} ... --api-key ...（或 --api-key-env ...）或通过安装向导配置 API Key。`;
}

export function registerProvidersCommands(cli: CliContext) {
  const { program, config, client, output } = cli;
  function parseHeaderPairs(pairs: readonly string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const pair of pairs) {
      const idx = pair.indexOf(':');
      if (idx <= 0) throw new InvalidArgumentError('请求头格式应为 Name:Value');
      out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    }
    return out;
  }
  const providerCommand = program
    .command('provider')
    .description('管理原生与代理 API 网关模型通道');
  providerCommand
    .command('list')
    .description('列出已配置的模型通道')
    .addOption(
      new Option('--agent <agent>', '按 Agent 过滤').argParser((id) => {
        if (!agentIdPattern.test(id)) throw new InvalidArgumentError('无效的运行时 ID');
        return id;
      }),
    )
    .addOption(new Option('--wire-api <wireApi>', '按协议过滤').choices([...providerWireApis]))
    .action(async (opts: { agent?: string; wireApi?: ProviderWireApi }) =>
      output(
        await client().providers({
          ...(opts.agent !== undefined && { agent: opts.agent }),
          ...(opts.wireApi !== undefined && { wireApi: opts.wireApi }),
        }),
      ),
    );
  providerCommand
    .command('add <id>')
    .description('新增或更新一个代理 API 网关通道')
    .requiredOption('--label <label>', '展示名称')
    .addOption(
      new Option('--wire-api <wireApi>', '上游协议类型')
        .choices([...providerWireApis])
        .makeOptionMandatory(),
    )
    .requiredOption('--base-url <url>', '网关 Base URL（http/https）')
    .option('--model <model>', '默认模型名称')
    .option('--models <list>', '候选模型列表，逗号分隔')
    .option('--api-key-env <env>', '从本机环境变量读取 API Key')
    .option('--api-key <key>', '直接写入本机 0600 配置文件的 API Key')
    .option('--verify', '保存前先向上游网关验证连通性、鉴权与 /models')
    .option('--default', '保存后同时设为该协议的默认网关')
    .option(
      '--header <name:value>',
      '非敏感自定义请求头（可重复指定）',
      (value: string, prev: string[]) => [...prev, value],
      [] as string[],
    )
    .action(
      async (
        id: string,
        opts: {
          label: string;
          wireApi: ProviderWireApi;
          baseUrl: string;
          model?: string;
          models?: string;
          apiKeyEnv?: string;
          apiKey?: string;
          verify?: boolean;
          default?: boolean;
          header: string[];
        },
      ) => {
        if (!providerIdPattern.test(id)) throw new InvalidArgumentError('无效的通道 ID');
        const publicHeaders = parseHeaderPairs(opts.header);
        const models = opts.models
          ?.split(',')
          .map((m) => m.trim())
          .filter(Boolean);
        const api = client();
        if (opts.verify) {
          const probe = await api.probeProviderDraft({
            wireApi: opts.wireApi,
            baseUrl: opts.baseUrl,
            ...(Object.keys(publicHeaders).length && { publicHeaders }),
            ...(opts.apiKeyEnv && { apiKeyEnv: opts.apiKeyEnv }),
            ...(opts.apiKey !== undefined && { apiKey: opts.apiKey }),
            existingId: id,
          });
          if (!probe.ok) {
            throw new Error(`网关验证失败：${probe.error ?? '无法连接上游网关'}`);
          }
        }
        const saved = await api.upsertProvider({
          id,
          label: opts.label,
          wireApi: opts.wireApi,
          baseUrl: opts.baseUrl,
          ...(opts.model && { defaultModel: opts.model }),
          ...(models?.length && { models }),
          ...(Object.keys(publicHeaders).length && { publicHeaders }),
          ...(opts.apiKeyEnv && { apiKeyEnv: opts.apiKeyEnv }),
          ...(opts.apiKey !== undefined && { apiKey: opts.apiKey }),
        });
        if (opts.default) {
          await api.setProviderDefault(opts.wireApi, saved.id);
          output({ ...saved, isDefault: true });
          return;
        }
        output(saved);
      },
    );
  providerCommand
    .command('default [providerId]')
    .description('查看、设置或清除各协议的默认模型网关（新建会话自动生效）')
    .option('--clear [wireApi]', '清除指定协议（或全部协议）的默认网关，恢复走原生')
    .option('--device <deviceId>', '可选：操作指定配对远程设备')
    .option('--json', '以 JSON 格式输出')
    .action(
      async (
        providerId: string | undefined,
        opts: { clear?: boolean | string; device?: string; json?: boolean },
      ) => {
        const api = client();
        const deviceId = opts.device;
        if (providerId && opts.clear !== undefined) {
          throw new InvalidArgumentError('不能同时指定通道 ID 和 --clear');
        }

        const printDefaults = (
          defaults: ProviderDefaults,
          labelById?: ReadonlyMap<string, string>,
          warnings: readonly string[] = [],
        ) => {
          if (opts.json) {
            output({
              defaults,
              ...(warnings.length > 0 && { warnings }),
            });
            return;
          }
          for (const wireApi of providerWireApis) {
            const current = defaults[wireApi];
            if (current) {
              const label = labelById?.get(current);
              console.log(`${wireApi}: ${current}${label ? ` (${label})` : ''}`);
            } else {
              console.log(`${wireApi}: ${nativeProviderId} (原生默认)`);
            }
          }
          for (const warning of warnings) {
            console.error(warning);
          }
        };

        if (opts.clear !== undefined) {
          let defaults: ProviderDefaults;
          if (typeof opts.clear === 'string') {
            const wireApi = opts.clear.trim() as ProviderWireApi;
            if (!providerWireApis.includes(wireApi)) {
              throw new InvalidArgumentError(
                `无效的协议类型「${opts.clear}」，可选：${providerWireApis.join(', ')}`,
              );
            }
            ({ defaults } = await api.setProviderDefault(wireApi, null, { deviceId }));
          } else {
            ({ defaults } = await api.providerDefaults({ deviceId }));
            for (const wireApi of providerWireApis) {
              if (defaults[wireApi]) {
                ({ defaults } = await api.setProviderDefault(wireApi, null, { deviceId }));
              }
            }
          }
          printDefaults(defaults);
          return;
        }

        if (providerId) {
          const normalizedId = providerId.trim().toLowerCase();
          if (!providerIdPattern.test(normalizedId)) {
            throw new InvalidArgumentError('无效的通道 ID');
          }
          if (normalizedId === nativeProviderId) {
            throw new InvalidArgumentError('恢复原生默认请使用 --clear [wireApi]');
          }
          const profiles = await api.providers({ deviceId });
          const target = profiles.find((p) => p.id === normalizedId);
          if (!target || target.mode !== 'proxy' || !target.wireApi) {
            throw new Error(`未找到代理模型通道「${normalizedId}」。`);
          }
          const { defaults } = await api.setProviderDefault(target.wireApi, target.id, {
            deviceId,
          });
          const missingCredsWarning = buildMissingCredentialsWarning(target);
          printDefaults(
            defaults,
            new Map(profiles.map((p) => [p.id, p.label])),
            missingCredsWarning ? [missingCredsWarning] : [],
          );
          return;
        }

        const [{ defaults }, profiles] = await Promise.all([
          api.providerDefaults({ deviceId }),
          api.providers({ deviceId }),
        ]);
        printDefaults(defaults, new Map(profiles.map((p) => [p.id, p.label])));
      },
    );
  providerCommand
    .command('probe')
    .description('不落盘直接验证草稿代理网关的连通性、鉴权与上游 /models')
    .addOption(
      new Option('--wire-api <wireApi>', '上游协议类型')
        .choices([...providerWireApis])
        .makeOptionMandatory(),
    )
    .requiredOption('--base-url <url>', '网关 Base URL（http/https）')
    .option('--api-key-env <env>', '本机环境变量名')
    .option('--api-key <key>', '临时用于验证的 API Key')
    .option('--existing-id <id>', '复用已保存通道的凭据')
    .option(
      '--header <name:value>',
      '非敏感自定义请求头（可重复指定）',
      (value: string, prev: string[]) => [...prev, value],
      [] as string[],
    )
    .action(
      async (opts: {
        wireApi: ProviderWireApi;
        baseUrl: string;
        apiKeyEnv?: string;
        apiKey?: string;
        existingId?: string;
        header: string[];
      }) => {
        const publicHeaders = parseHeaderPairs(opts.header);
        const result = await client().probeProviderDraft({
          wireApi: opts.wireApi,
          baseUrl: opts.baseUrl,
          ...(Object.keys(publicHeaders).length && { publicHeaders }),
          ...(opts.apiKeyEnv && { apiKeyEnv: opts.apiKeyEnv }),
          ...(opts.apiKey !== undefined && { apiKey: opts.apiKey }),
          ...(opts.existingId && { existingId: opts.existingId }),
        });
        output(result);
        if (!result.ok) process.exitCode = 1;
      },
    );
  providerCommand
    .command('test <id>')
    .description('测试模型通道连通性与可用模型探测')
    .action(async (id: string) => {
      const result = await client().probeProvider(id);
      output(result);
      if (!result.ok) process.exitCode = 1;
    });
  providerCommand
    .command('models <id>')
    .description('从上游代理网关拉取实时可用模型目录')
    .option('--refresh', '跳过缓存强制重新向上游查询')
    .action(async (id: string, opts: { refresh?: boolean }) =>
      output(await client().providerModels(id, { refresh: opts.refresh })),
    );
  providerCommand
    .command('remove <id>')
    .description('删除一个自定义代理模型通道')
    .action(async (id: string) => output(await client().deleteProvider(id)));
  const providerExtCommand = providerCommand
    .command('extension')
    .description('安装与管理本机代理网关扩展（provider-extensions.json）');
  providerExtCommand
    .command('list')
    .description('列出已安装的代理网关扩展模块及元数据')
    .action(async () => {
      const { listProviderExtensionEntries } = await import('./provider-extensions.ts');
      output(await listProviderExtensionEntries(config.state, process.env));
    });
  providerExtCommand
    .command('add <targets...>')
    .description(
      '安装并注册一个或多个代理网关扩展（支持 npm 包名、.tgz 或本地模块路径，重启服务后生效）',
    )
    .option('--options <json>', '传递给扩展 create() 的 JSON 对象配置（仅单目标时可用）')
    .option('--registry <url>', '指定 npm registry 地址（默认沿用本机配置或已记录的 registry）')
    .option('--upgrade', '强制从 npm 重新安装最新版本（沿用已记录的 registry）', false)
    .action(
      async (
        targets: string[],
        opts: { options?: string; registry?: string; upgrade?: boolean },
      ) => {
        const { addProviderExtensionEntries } = await import('./provider-extensions.ts');
        const result = await addProviderExtensionEntries(config.state, targets, {
          options: parseJsonOptions(opts.options),
          registry: opts.registry,
          upgrade: opts.upgrade,
          env: process.env,
        });
        output(result);
        if (await isLocalDaemonReachable(config.port)) {
          const hasManagedPid = Boolean(readLiveDaemonPid(config.state));
          console.error(
            hasManagedPid
              ? '提示：检测到本机 Pier 后台服务正在运行，执行 pier connect --restart 重启后新代理网关扩展即可生效。'
              : '提示：检测到本机 Pier 服务正在运行，请重启当前 pier serve 进程以加载新代理网关扩展。',
          );
        }
      },
    );
  providerExtCommand
    .command('remove <target>')
    .description('从扩展清单移除指定的代理网关扩展（支持扩展 ID、npm 包名或模块路径）')
    .action(async (target: string) => {
      const { removeProviderExtensionEntry } = await import('./provider-extensions.ts');
      const result = await removeProviderExtensionEntry(config.state, target, process.env);
      output(result);
      if (await isLocalDaemonReachable(config.port)) {
        const hasManagedPid = Boolean(readLiveDaemonPid(config.state));
        console.error(
          hasManagedPid
            ? '提示：检测到本机 Pier 后台服务正在运行，执行 pier connect --restart 重启后变更即可生效。'
            : '提示：检测到本机 Pier 服务正在运行，请重启当前 pier serve 进程使变更生效。',
        );
      }
    });
  const runtimeCommand = program
    .command('runtime')
    .description(
      '安装与管理本机运行时扩展（runtimes.json），零手改 JSON 即可接入 Codex/Claude/Agy',
    );
  runtimeCommand
    .command('status')
    .description('查看本机运行时托管进程和活跃会话统计')
    .action(async () => {
      const { inspectRuntimeBroker } = await import('./runtime-broker-client.ts');
      output(await inspectRuntimeBroker(config.state));
    });
  runtimeCommand
    .command('stop')
    .description('停止空闲的本机运行时托管进程')
    .option('--force', '强制停止，包括活跃会话', false)
    .action(async (opts: { force: boolean }) => {
      const { stopRuntimeBroker } = await import('./runtime-broker-client.ts');
      output(await stopRuntimeBroker(config.state, { force: opts.force }));
    });
  runtimeCommand
    .command('reload')
    .description('重载已变更版本或配置的本机运行时托管进程（默认优雅重载，可加 --force 强制重载）')
    .option('--force', '忽略当前阻塞并强制重载运行时托管进程', false)
    .action(async (opts: { force: boolean }) => {
      output(await client().reloadRuntimeBroker({ force: opts.force }));
    });
  runtimeCommand
    .command('list')
    .description('列出当前已注册的本机运行时扩展')
    .action(async () => {
      const { listRuntimeEntries } = await import('./runtimes.ts');
      output(await listRuntimeEntries(config.state, process.env));
    });
  runtimeCommand
    .command('add <targets...>')
    .description(
      `安装并注册一个或多个运行时（支持简称 ${Object.keys(builtinRuntimeAliases).join(' / ')}、npm 包名、.tgz 或本地模块路径）`,
    )
    .option('--options <json>', '传递给扩展 create() 的 JSON 对象配置（仅单目标时可用）')
    .option(
      '--registry <url>',
      '指定 npm registry 地址（默认沿用本机配置，官方包 404 时自动回退 npmjs）',
    )
    .option('--upgrade', '强制从 npm 重新安装最新版本', false)
    .action(
      async (
        targets: string[],
        opts: { options?: string; registry?: string; upgrade?: boolean },
      ) => {
        const { addRuntimeEntries } = await import('./runtimes.ts');
        const result = await addRuntimeEntries(config.state, targets, {
          options: parseJsonOptions(opts.options),
          registry: opts.registry,
          upgrade: opts.upgrade,
          env: process.env,
        });
        output(result);
        if (await isLocalDaemonReachable(config.port)) {
          const hasManagedPid = Boolean(readLiveDaemonPid(config.state));
          console.error(
            hasManagedPid
              ? '提示：检测到本机 Pier 后台服务正在运行，执行 pier connect --restart 重启后新运行时即可生效。'
              : '提示：检测到本机 Pier 服务正在运行，请重启当前 pier serve 进程以加载新运行时。',
          );
        }
        if (result.added.some((item) => item.id === 'agy-app')) {
          console.error(
            '提示：agy-app 运行时需要本机或桌面端开启对应的 Sidecar 服务才能发现并读写活跃会话；未开启时仅完成扩展注册。',
          );
        }
      },
    );
  runtimeCommand
    .command('remove <target>')
    .description('从本机运行时清单移除指定扩展（支持简称、ID、包名或模块路径）')
    .action(async (target: string) => {
      const { removeRuntimeEntry } = await import('./runtimes.ts');
      const result = await removeRuntimeEntry(config.state, target, process.env);
      output(result);
      if (await isLocalDaemonReachable(config.port)) {
        const hasManagedPid = Boolean(readLiveDaemonPid(config.state));
        console.error(
          hasManagedPid
            ? '提示：检测到本机 Pier 后台服务正在运行，执行 pier connect --restart 重启后变更即可生效。'
            : '提示：检测到本机 Pier 服务正在运行，请重启当前 pier serve 进程使变更生效。',
        );
      }
    });
  const cliExtCommand = program
    .command('extension')
    .description('管理可插拔 CLI 扩展命令（cli-extensions.json）');
  cliExtCommand
    .command('list')
    .description('列出已注册的 CLI 扩展模块')
    .action(async () => {
      const { readCliExtensionEntries } = await import('./cli-extensions.ts');
      output(await readCliExtensionEntries(config.state, process.env));
    });
  cliExtCommand
    .command('add <modulePath>')
    .description('校验并注册一个 CLI 扩展模块（立即在 pier 命令中可用）')
    .option('--options <json>', '传递给扩展 register() 的 JSON 对象配置')
    .action(async (modulePath: string, opts: { options?: string }) => {
      const { addCliExtensionEntry } = await import('./cli-extensions.ts');
      output(
        await addCliExtensionEntry(
          config.state,
          modulePath,
          parseJsonOptions(opts.options),
          process.env,
        ),
      );
    });
  cliExtCommand
    .command('remove <modulePath>')
    .description('从 CLI 扩展清单移除指定模块')
    .action(async (modulePath: string) => {
      const { removeCliExtensionEntry } = await import('./cli-extensions.ts');
      output(await removeCliExtensionEntry(config.state, modulePath, process.env));
    });
}
