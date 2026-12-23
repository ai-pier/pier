import { Command, InvalidArgumentError } from 'commander';
import type { PierClient } from '@ai-pier/sdk';
import {
  AUTO_UPDATE_DEFAULT_COUNTDOWN_SEC,
  AUTO_UPDATE_DEFAULT_SNOOZE_MIN,
  AUTO_UPDATE_MAX_COUNTDOWN_SEC,
  AUTO_UPDATE_MAX_IDLE_GRACE_SEC,
  AUTO_UPDATE_MAX_INTERVAL_MIN,
  AUTO_UPDATE_MAX_SNOOZE_MIN,
  AUTO_UPDATE_MIN_COUNTDOWN_SEC,
  AUTO_UPDATE_MIN_IDLE_GRACE_SEC,
  AUTO_UPDATE_MIN_INTERVAL_MIN,
  AUTO_UPDATE_MIN_SNOOZE_MIN,
  type AutoUpdateMode,
} from './auto-update-limits.ts';
import { isLocalDaemonReachable } from './daemon-probe.ts';

export type AutoUpdateCliClient = Pick<PierClient, 'requestJson'> &
  Partial<
    Pick<PierClient, 'deviceAutoUpdateStatus' | 'checkDeviceAutoUpdate' | 'applyDeviceAutoUpdate'>
  >;

export interface AutoUpdateCliContext {
  program: Command;
  config: { state: string; port: number };
  cliVersion: string;
  entryScript?: string;
  client(): AutoUpdateCliClient;
  output(value: unknown): void;
  isReachable?: (port: number) => Promise<boolean>;
}

function parseDeviceOption(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new InvalidArgumentError('--device 必须提供有效的非空设备 ID');
  }
  return trimmed;
}

function parseModeOption(raw: string): AutoUpdateMode {
  const trimmed = raw.trim();
  if (trimmed === 'countdown' || trimmed === 'idle') return trimmed;
  throw new InvalidArgumentError('--mode 仅支持 countdown 或 idle');
}

function parseIntOption(name: string, min: number, max: number) {
  return (raw: string): number => {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new InvalidArgumentError(`${name} 必须是整数（范围 ${min}..${max}）`);
    }
    const num = Number(trimmed);
    if (!Number.isInteger(num) || num < min || num > max) {
      throw new InvalidArgumentError(`${name} 必须在 ${min}..${max} 之间`);
    }
    return num;
  };
}

async function buildOfflineStatus(ctx: AutoUpdateCliContext) {
  const [
    { evaluateAutoUpdateEligibility, reconcilePostRestartUpgradeState },
    { isSafeAutoUpdateVersion },
  ] = await Promise.all([import('./auto-update-config.ts'), import('./auto-update-checker.ts')]);
  const state = reconcilePostRestartUpgradeState(ctx.config.state, ctx.cliVersion);
  const eligibility = await evaluateAutoUpdateEligibility({
    stateDir: ctx.config.state,
    entryScript: ctx.entryScript ?? process.argv[1],
  });
  const cliHasUpdate = isSafeAutoUpdateVersion(
    ctx.cliVersion,
    state.lastKnownLatest,
    state.skippedVersions,
    '@ai-pier/cli',
  );
  return {
    ...state,
    currentVersion: ctx.cliVersion,
    eligible: eligibility.eligible,
    ineligibleReason: eligibility.ineligibleReason,
    ineligibleMessage: eligibility.ineligibleMessage,
    canSelfRestart: eligibility.canSelfRestart,
    hasUpdate: cliHasUpdate || state.pendingExtensions.length > 0,
    offline: true,
  };
}

export function createAutoUpdateProgram(ctx: Omit<AutoUpdateCliContext, 'program'>): Command {
  const program = new Command().name('pier').exitOverride();
  registerAutoUpdateCommands({ ...ctx, program });
  return program;
}

export function registerAutoUpdateCommands(ctx: AutoUpdateCliContext) {
  const { program, config, client, output } = ctx;
  const checkReachable = ctx.isReachable ?? isLocalDaemonReachable;

  const cmd = program
    .command('auto-update')
    .description(
      '管理自动更新与无感重启（默认预告倒计时，可选仅空闲模式；CLI + 已装插件 + 运行时 + 模型网关扩展）',
    );

  cmd
    .command('status')
    .description('查看当前或指定远端设备的自动更新开关、版本检查结果、资格状态与退避信息')
    .option(
      '--device <deviceId>',
      '查询指定已配对设备（或 Hub 本机 ID）的自动更新状态',
      parseDeviceOption,
    )
    .action(async (opts: { device?: string }) => {
      if (opts.device) {
        const api = client();
        if (!api.deviceAutoUpdateStatus) {
          throw new Error('当前 CLI 客户端不支持跨设备自动更新查询。');
        }
        output(await api.deviceAutoUpdateStatus(opts.device));
        return;
      }
      if (await checkReachable(config.port)) {
        output(await client().requestJson('/api/system/auto-update'));
        return;
      }
      output(await buildOfflineStatus(ctx));
    });

  cmd
    .command('enable')
    .description('开启自动更新（默认预告倒计时自动升级并重启，失败自动回滚）')
    .option(
      '--mode <mode>',
      '自动更新模式：countdown（预告倒计时，默认）或 idle（仅空闲时更新）',
      parseModeOption,
    )
    .option(
      '--countdown-sec <seconds>',
      `预告倒计时秒数（${AUTO_UPDATE_MIN_COUNTDOWN_SEC}..${AUTO_UPDATE_MAX_COUNTDOWN_SEC}，默认 ${AUTO_UPDATE_DEFAULT_COUNTDOWN_SEC}）`,
      parseIntOption(
        '--countdown-sec',
        AUTO_UPDATE_MIN_COUNTDOWN_SEC,
        AUTO_UPDATE_MAX_COUNTDOWN_SEC,
      ),
    )
    .option(
      '--interval <minutes>',
      `检查间隔分钟数（${AUTO_UPDATE_MIN_INTERVAL_MIN}..${AUTO_UPDATE_MAX_INTERVAL_MIN}，默认 30）`,
      parseIntOption('--interval', AUTO_UPDATE_MIN_INTERVAL_MIN, AUTO_UPDATE_MAX_INTERVAL_MIN),
    )
    .option(
      '--idle-sec <seconds>',
      `仅空闲模式连续空闲等待秒数（${AUTO_UPDATE_MIN_IDLE_GRACE_SEC}..${AUTO_UPDATE_MAX_IDLE_GRACE_SEC}，默认 120）`,
      parseIntOption('--idle-sec', AUTO_UPDATE_MIN_IDLE_GRACE_SEC, AUTO_UPDATE_MAX_IDLE_GRACE_SEC),
    )
    .option('--no-extensions', '仅检查 CLI，不同步升级已装插件、运行时与模型网关扩展')
    .action(
      async (opts: {
        mode?: AutoUpdateMode;
        countdownSec?: number;
        interval?: number;
        idleSec?: number;
        extensions?: boolean;
      }) => {
        const patch = {
          enabled: true,
          ...(opts.mode !== undefined && { mode: opts.mode }),
          ...(opts.countdownSec !== undefined && { countdownSec: opts.countdownSec }),
          ...(opts.interval !== undefined && { checkIntervalMin: opts.interval }),
          ...(opts.idleSec !== undefined && { idleGraceSec: opts.idleSec }),
          ...(opts.extensions === false && { includeExtensions: false }),
        };
        if (await checkReachable(config.port)) {
          output(
            await client().requestJson('/api/system/auto-update', {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(patch),
            }),
          );
          return;
        }
        const { patchAutoUpdateConfig } = await import('./auto-update-config.ts');
        patchAutoUpdateConfig(config.state, patch);
        output(await buildOfflineStatus(ctx));
      },
    );

  cmd
    .command('disable')
    .description('关闭自动更新')
    .action(async () => {
      if (await checkReachable(config.port)) {
        output(
          await client().requestJson('/api/system/auto-update', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: false }),
          }),
        );
        return;
      }
      const { patchAutoUpdateConfig } = await import('./auto-update-config.ts');
      patchAutoUpdateConfig(config.state, { enabled: false });
      output(await buildOfflineStatus(ctx));
    });

  cmd
    .command('defer')
    .description('暂缓当前自动更新倒计时，或跳过当前待更新版本')
    .option(
      '--minutes <minutes>',
      `暂缓分钟数（${AUTO_UPDATE_MIN_SNOOZE_MIN}..${AUTO_UPDATE_MAX_SNOOZE_MIN}，默认 ${AUTO_UPDATE_DEFAULT_SNOOZE_MIN}）`,
      parseIntOption('--minutes', AUTO_UPDATE_MIN_SNOOZE_MIN, AUTO_UPDATE_MAX_SNOOZE_MIN),
    )
    .option('--skip', '跳过当前待更新版本（发现更高版本后自动恢复提醒）')
    .action(async (opts: { minutes?: number; skip?: boolean }) => {
      if (opts.skip && opts.minutes !== undefined) {
        throw new InvalidArgumentError('--skip 与 --minutes 不能同时使用');
      }
      const body = opts.skip
        ? { skipVersion: true }
        : opts.minutes !== undefined
          ? { minutes: opts.minutes }
          : {};
      if (await checkReachable(config.port)) {
        output(
          await client().requestJson('/api/system/auto-update/defer', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
        );
        return;
      }
      const { deferAutoUpdateState } = await import('./auto-update-countdown.ts');
      deferAutoUpdateState(config.state, ctx.cliVersion, body);
      output(await buildOfflineStatus(ctx));
    });

  cmd
    .command('check')
    .description(
      '立即检查本机或指定远端设备的 CLI 与已装插件/运行时/模型网关扩展是否有可用稳定更新',
    )
    .option(
      '--device <deviceId>',
      '触发指定已配对设备（或 Hub 本机 ID）立即检查更新',
      parseDeviceOption,
    )
    .action(async (opts: { device?: string }) => {
      if (opts.device) {
        const api = client();
        if (!api.checkDeviceAutoUpdate) {
          throw new Error('当前 CLI 客户端不支持跨设备自动更新检查。');
        }
        output(await api.checkDeviceAutoUpdate(opts.device));
        return;
      }
      if (await checkReachable(config.port)) {
        output(
          await client().requestJson('/api/system/auto-update/check', {
            method: 'POST',
          }),
        );
        return;
      }
      const [{ readAutoUpdateState, writeAutoUpdateState }, { checkForUpdates }] =
        await Promise.all([import('./auto-update-config.ts'), import('./auto-update-checker.ts')]);
      const before = readAutoUpdateState(config.state);
      const result = await checkForUpdates({
        stateDir: config.state,
        currentVersion: ctx.cliVersion,
        includeExtensions: before.includeExtensions,
        skippedVersions: before.skippedVersions,
      });
      writeAutoUpdateState(config.state, {
        ...before,
        lastCheckedAt: result.checkedAt,
        lastKnownLatest: result.cliLatest,
        pendingExtensions: result.pendingExtensions,
        phase: result.hasUpdate ? 'update_available' : result.errors.length ? 'failed' : 'idle',
        lastError: result.errors.length ? result.errors.join('; ').slice(0, 512) : null,
      });
      output(await buildOfflineStatus(ctx));
    });

  cmd
    .command('now')
    .alias('apply')
    .description('立即执行更新并安全重启后台守护进程（失败自动回滚）')
    .option(
      '--device <deviceId>',
      '触发指定已配对设备（或 Hub 本机 ID）执行更新与安全重启',
      parseDeviceOption,
    )
    .option('--force', '忽略闲时检查与失败退避窗口强制执行更新')
    .action(async (opts: { device?: string; force?: boolean }) => {
      if (opts.device) {
        const api = client();
        if (!api.applyDeviceAutoUpdate) {
          throw new Error('当前 CLI 客户端不支持跨设备触发自动更新。');
        }
        output(await api.applyDeviceAutoUpdate(opts.device, { force: Boolean(opts.force) }));
        return;
      }
      if (!(await checkReachable(config.port))) {
        throw new Error(
          '本机 Pier 后台守护进程未运行，无法通过自动更新接口重启。请先运行 pier connect 或使用 pier upgrade。',
        );
      }
      output(
        await client().requestJson('/api/system/auto-update/apply', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: Boolean(opts.force) }),
        }),
      );
    });
}
