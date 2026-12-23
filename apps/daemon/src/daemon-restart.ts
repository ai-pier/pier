import { globalInstall } from './upgrade-npm.ts';
import { resolve } from 'node:path';
import { z } from 'zod';
import { pendingExtensionUpdateSchema, type PendingExtensionUpdate } from './auto-update-config.ts';
import { upgradePendingExtensions, type UpgradeExtensionResult } from './auto-update-extensions.ts';
import {
  shouldSyncSkillsAfterAutoUpdate,
  syncAgentSkillsAfterUpgrade,
} from './auto-update-skill-sync.ts';
import { daemonPaths, type DaemonOptions } from './daemon-control.ts';
import { detach, detachWithIpc, receiveHandoff } from './daemon-handoff.ts';
import { restartCommand } from './daemon-restart-command.ts';
import { runGuardedUpgrade } from './upgrade-guard.ts';
import { versionSchema } from './upgrade-state.ts';

export { restartCommand };
const plan = z
  .strictObject({
    entry: z.string().min(1).optional(),
    version: versionSchema.optional(),
    extensions: z.array(pendingExtensionUpdateSchema).max(64).optional(),
  })
  .nullable();

export interface RestartCandidate {
  entry?: string;
  version?: string;
  extensions?: readonly PendingExtensionUpdate[];
}

export interface RestartHandoffDeps {
  globalInstallFn?: typeof globalInstall;
  upgradeExtensionsFn?: typeof upgradePendingExtensions;
  runGuardedUpgradeFn?: typeof runGuardedUpgrade;
  syncSkillsFn?: typeof syncAgentSkillsAfterUpgrade;
  env?: NodeJS.ProcessEnv;
}

function daemonResult(result: unknown, options: DaemonOptions) {
  const { pid } = z.object({ pid: z.number().int().positive() }).parse(result);
  return { started: true, pid, port: options.port, logFile: daemonPaths(options.stateDir).logFile };
}

export async function restartWithIpc(
  entryScript: string,
  options: DaemonOptions,
  log: number,
  candidate?: { entry: string; version: string },
) {
  return daemonResult(
    await detachWithIpc(entryScript, restartCommand, options, log, candidate ?? null),
    options,
  );
}

export async function restartBackgroundDaemon(
  entryScript: string,
  options: DaemonOptions,
  candidate?: RestartCandidate,
) {
  return daemonResult(
    await detach(entryScript, restartCommand, options, candidate ?? null),
    options,
  );
}

export async function executeRestartHandoffPlan(
  entryScript: string,
  options: DaemonOptions,
  version: string,
  payload: unknown,
  deps: RestartHandoffDeps = {},
) {
  const candidate = plan.parse(payload);
  const entry = candidate?.entry;
  const extensions = candidate?.extensions ?? [];
  const targetVersion = candidate?.version;
  const env = deps.env ?? process.env;
  const runGlobalInstall = deps.globalInstallFn ?? globalInstall;
  const runUpgradeExtensions = deps.upgradeExtensionsFn ?? upgradePendingExtensions;
  const runGuarded = deps.runGuardedUpgradeFn ?? runGuardedUpgrade;
  const runSkillSync = deps.syncSkillsFn ?? syncAgentSkillsAfterUpgrade;

  const cliInstall = targetVersion
    ? entry
      ? async () => ({ entry: resolve(entry), version: targetVersion })
      : await runGlobalInstall(entryScript, targetVersion)
    : undefined;

  let resolvedEntry = entryScript;
  let cliUpgraded = false;
  let extensionResults: UpgradeExtensionResult[] = [];

  const install =
    cliInstall || extensions.length > 0
      ? async () => {
          if (extensions.length > 0) {
            extensionResults = await runUpgradeExtensions(options.stateDir, extensions, { env });
            const failed = extensionResults.filter((r) => r.error);
            for (const item of failed) {
              console.warn('pier.auto_update.extension_failed', item.packageName, item.error);
            }
            if (!cliInstall && extensionResults.every((r) => !r.upgraded)) {
              const detail = failed.map((f) => `${f.packageName}: ${f.error}`).join('; ');
              throw new Error(detail || '扩展升级未成功完成。');
            }
          }
          if (cliInstall) {
            const installed = await cliInstall();
            resolvedEntry = installed.entry;
            cliUpgraded = true;
            return installed;
          }
          resolvedEntry = entryScript;
          return { entry: entryScript, version };
        }
      : undefined;

  // Post-switch Agent Skills sync MUST run strictly AFTER runGuardedUpgrade
  // finishes verification, closes the 503 restart freeze window, and releases
  // the daemon control lock. If upgrade fails or rolls back, runGuarded throws
  // and skill sync is never invoked.
  const result = await runGuarded({
    ...options,
    current: { entry: entryScript, version },
    targetVersion: targetVersion ?? version,
    bin: entryScript,
    install,
  });

  if (shouldSyncSkillsAfterAutoUpdate({ cliUpgraded, extensionResults })) {
    try {
      await runSkillSync({
        entryScript: resolvedEntry,
        stateDir: options.stateDir,
        port: options.port,
        env,
      });
    } catch (error) {
      console.warn(
        'pier.auto_update.skill_sync_failed',
        JSON.stringify({
          entryScript: resolvedEntry,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 512),
        }),
      );
    }
  }

  return result;
}

export function runRestartHandoff(
  entryScript: string,
  options: DaemonOptions,
  execute: boolean,
  version: string,
) {
  return receiveHandoff(entryScript, restartCommand, execute, (payload) =>
    executeRestartHandoffPlan(entryScript, options, version, payload),
  );
}
