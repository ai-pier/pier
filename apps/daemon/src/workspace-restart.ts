import { existsSync } from 'node:fs';
import { currentManagedDaemon, withDaemonControl } from './daemon-control.ts';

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
  /** Releases a previously claimed slot if handoff was aborted before starting. */
  releaseClaim(): void;
  /** Runs the detached restart chain. Only invoked after the 202 response is scheduled. */
  runTrigger(): Promise<void>;
  /** Runs an alternate detached trigger under the same in-flight guard, releasing on error. */
  runCustomTrigger(trigger: () => Promise<void>): Promise<void>;
}

export interface CreateWorkspaceRestartDeps {
  stateDir: string;
  /** Explicit capability override; embedders and tests use this to state the fact. */
  canSelfRestart?: boolean;
  /** Executor for hosts that provide their own restart capability. */
  triggerRestart?: () => Promise<void> | void;
  /** Executor for the entry verified from the daemon's persisted ownership. */
  restartManagedDaemon?: (entryScript: string) => Promise<void> | void;
  expectedReturnSec?: number;
}

export function detectSelfRestart(stateDir: string): SelfRestartEvidence {
  const owner = currentManagedDaemon(stateDir);
  if (!owner || !existsSync(owner.entry)) return { canSelfRestart: false };
  return { canSelfRestart: true, entryScript: owner.entry };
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
  const { restartManagedDaemon, triggerRestart } = deps;
  const expectedReturnSec = deps.expectedReturnSec ?? WORKSPACE_RESTART_EXPECTED_RETURN_SEC;
  let claimedTrigger: typeof triggerRestart;
  let inFlight = false;

  function resolveTrigger() {
    if (!restartManagedDaemon) return triggerRestart;
    // The launcher publishes ownership after HTTP readiness. Read it when
    // reporting or claiming the capability so an early read cannot freeze it.
    const { entryScript } = detectSelfRestart(deps.stateDir);
    if (entryScript) return () => restartManagedDaemon(entryScript);
  }

  async function guardLockHeld(): Promise<boolean> {
    try {
      await withDaemonControl(deps.stateDir, async () => undefined);
      return false;
    } catch (error) {
      if (lockIsBusy(error)) return true;
      throw error;
    }
  }

  async function claim(): Promise<RestartClaim> {
    const trigger = resolveTrigger();
    if (!(deps.canSelfRestart ?? Boolean(trigger))) {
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
    if ((await guardLockHeld()) || inFlight) {
      return {
        ok: false,
        status: 409,
        code: 'restart_in_progress',
        message: '已有重启或升级操作正在执行，请等待其完成。',
      };
    }
    claimedTrigger = trigger;
    inFlight = true;
    return { ok: true };
  }

  async function runTrigger(): Promise<void> {
    try {
      await claimedTrigger?.();
    } catch (error) {
      // The 202 was already sent; release the slot so the administrator can retry.
      claimedTrigger = undefined;
      inFlight = false;
      throw error;
    }
  }

  function releaseClaim(): void {
    claimedTrigger = undefined;
    inFlight = false;
  }

  async function runCustomTrigger(trigger: () => Promise<void>): Promise<void> {
    try {
      await trigger();
    } catch (error) {
      releaseClaim();
      throw error;
    }
  }

  return {
    get canSelfRestart() {
      return deps.canSelfRestart ?? Boolean(resolveTrigger());
    },
    expectedReturnSec,
    claim,
    releaseClaim,
    runTrigger,
    runCustomTrigger,
  };
}
