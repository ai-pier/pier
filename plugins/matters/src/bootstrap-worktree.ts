import { isReadOnlyPermissionMode } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { WorktreePolicy } from './model.ts';
import { prepareWorktree, type WorktreeInfo } from './worktree.ts';

export interface BootstrapWorktreeOutcome {
  cwd: string;
  worktree: WorktreeInfo;
  worktreeManaged: boolean;
}

export async function prepareBootstrapWorktree(input: {
  host: PierPluginServerHost;
  requestId: string;
  cwd: string;
  title: string;
  deviceId?: string;
  permissionMode?: string;
  worktree: WorktreePolicy;
  branch?: string;
  baseBranch?: string;
  worktreeBase?: string;
}): Promise<BootstrapWorktreeOutcome> {
  const localId = input.host.workspace().id;
  const remote = Boolean(input.deviceId && input.deviceId !== localId);
  const readOnly = isReadOnlyPermissionMode(input.permissionMode);
  const prepared = await prepareWorktree({
    requestId: input.requestId,
    hasOperation: Boolean(await input.host.readOperation(input.requestId)),
    cwd: input.cwd,
    mode: 'work',
    worktree: input.worktree,
    branch: input.branch,
    goal: input.title,
    baseBranch: input.baseBranch,
    worktreeBase: input.worktreeBase,
    readOnly,
    remote,
    authorizeDirectory: input.host.authorizeDirectory
      ? (dir) => input.host.authorizeDirectory?.(dir)
      : undefined,
  });
  return {
    cwd: prepared.cwd,
    worktree: prepared.worktree,
    worktreeManaged: prepared.worktree.managed === true,
  };
}
