import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withDaemonControl } from './daemon-control.ts';
import { managedOwner } from './daemon-owner.ts';
import { windowsDaemon } from './windows-shutdown.ts';

export const WORKSPACE_RESTART_EXPECTED_RETURN_SEC = 30;

export interface RestartCapability {
  canSelfRestart: boolean;
}

export interface SelfRestartEvidence extends RestartCapability {
  entryScript?: string;
}

export type RestartClaim =
  | { ok: true }
  | {
      ok: false;
      status: 409;
      code: 'restart_unsupported' | 'restart_in_progress';
      message: string;
    };

export interface WorkspaceRestartManager {
  readonly canSelfRestart: boolean;
  readonly expectedReturnSec: number;
  claim(): Promise<RestartClaim>;
  /** Runs the detached restart chain. Only invoked after the 202 response is scheduled. */
  runTrigger(): Promise<void>;
}

export interface CreateWorkspaceRestartDeps {
  stateDir: string;
  /** Explicit capability override; embedders and tests use this to state the fact. */
  canSelfRestart?: boolean;
  /** Safe executor seam; production wires restartBackgroundDaemon, tests inject a spy. */
  triggerRestart?: () => Promise<void> | void;
  expectedReturnSec?: number;
}

function readPidShutdownKey(stateDir: string): string | undefined {
  try {
    const raw = readFileSync(join(stateDir, 'daemon.pid'), 'utf8').trim();
    if (/^\d+$/.test(raw)) return undefined;
    return windowsDaemon.parse(JSON.parse(raw)).shutdownKey;
  } catch {
    return undefined;
  }
}

// Confirm THIS process is the managed background daemon named in
// daemon-owner.json and that its entry script still exists. Foreground
// `pier serve`, container-owned or unverifiable processes must answer false:
// never guess ownership or kill a process we cannot prove.
export function detectSelfRestart(stateDir: string): SelfRestartEvidence {
  try {
    const owner = managedOwner(stateDir, process.pid, readPidShutdownKey(stateDir));
    if (!owner || !existsSync(owner.entry)) return { canSelfRestart: false };
    return { canSelfRestart: true, entryScript: owner.entry };
  } catch {
    return { canSelfRestart: false };
  }
}

function lockIsBusy(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (typeof cause === 'object' && cause !== null) {
    const errcode = (cause as { errcode?: unknown }).errcode;
    if (errcode === 5 || errcode === 'SQLITE_BUSY') return true;
  }
  return false;
}

export function createWorkspaceRestart(deps: CreateWorkspaceRestartDeps): WorkspaceRestartManager {
  const evidence = detectSelfRestart(deps.stateDir);
  const canSelfRestart =
    deps.canSelfRestart ?? (deps.triggerRestart ? true : evidence.canSelfRestart);
  const expectedReturnSec = deps.expectedReturnSec ?? WORKSPACE_RESTART_EXPECTED_RETURN_SEC;
  const trigger = deps.triggerRestart;
  let inFlight = false;

  async function guardLockHeld(): Promise<boolean> {
    try {
      await withDaemonControl(deps.stateDir, async () => undefined);
      return false;
    } catch (error) {
      return lockIsBusy(error);
    }
  }

  async function claim(): Promise<RestartClaim> {
    if (!canSelfRestart) {
      return {
        ok: false,
        status: 409,
        code: 'restart_unsupported',
        message:
          '当前运行方式不支持在页面内一键重启，请复制口令发给 Agent，或在服务所在设备执行 pier connect --restart。',
      };
    }
    if (inFlight) {
      return {
        ok: false,
        status: 409,
        code: 'restart_in_progress',
        message: '重启正在进行中，请等待服务恢复。',
      };
    }
    if (await guardLockHeld()) {
      return {
        ok: false,
        status: 409,
        code: 'restart_in_progress',
        message: '已有重启或升级操作正在执行，请等待其完成。',
      };
    }
    inFlight = true;
    return { ok: true };
  }

  async function runTrigger(): Promise<void> {
    try {
      if (trigger) await trigger();
    } catch (error) {
      // The 202 was already sent; release the slot so the administrator can retry.
      inFlight = false;
      throw error;
    }
  }

  return { canSelfRestart, expectedReturnSec, claim, runTrigger };
}
