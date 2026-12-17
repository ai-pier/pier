import { globalInstall } from './upgrade-npm.ts';
import { resolve } from 'node:path';
import { z } from 'zod';
import { daemonPaths, type DaemonOptions } from './daemon-control.ts';
import { detach, receiveHandoff } from './daemon-handoff.ts';
import { runGuardedUpgrade } from './upgrade-guard.ts';
import { versionSchema } from './upgrade-state.ts';

export const restartCommand = '__daemon-restart';
const plan = z
  .strictObject({ entry: z.string().min(1).optional(), version: versionSchema })
  .nullable();

export async function restartBackgroundDaemon(
  entryScript: string,
  options: DaemonOptions,
  candidate?: { entry?: string; version: string },
) {
  const { pid } = z
    .object({ pid: z.number().int().positive() })
    .parse(await detach(entryScript, restartCommand, options, candidate ?? null));
  return { started: true, pid, port: options.port, logFile: daemonPaths(options.stateDir).logFile };
}

export function runRestartHandoff(
  entryScript: string,
  options: DaemonOptions,
  execute: boolean,
  version: string,
) {
  return receiveHandoff(entryScript, restartCommand, execute, async (payload) => {
    const candidate = plan.parse(payload);
    const entry = candidate?.entry;
    const install = candidate
      ? entry
        ? async () => ({ entry: resolve(entry), version: candidate.version })
        : await globalInstall(entryScript, candidate.version)
      : undefined;
    return runGuardedUpgrade({
      ...options,
      current: { entry: entryScript, version },
      targetVersion: candidate?.version ?? version,
      bin: entryScript,
      install,
    });
  });
}
