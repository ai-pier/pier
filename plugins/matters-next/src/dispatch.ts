import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { z } from 'zod';
import {
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  PierError,
  resolveInheritedPermissionMode,
  resolvePermissionModeForCeiling,
  type PierMcpAccess,
  type ReplySettings,
} from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { MatterSettings } from './model.ts';
import type { dispatchSchema } from './schemas.ts';
import { prepareWorktree } from './worktree.ts';

export async function resolveDispatch(
  host: PierPluginServerHost,
  input: z.infer<typeof dispatchSchema>,
  settings: MatterSettings,
  lead: Awaited<ReturnType<PierPluginServerHost['readSessionConfiguration']>>,
  worktreeBase?: string,
) {
  const mode = input.mode ?? 'work';
  const defaults = settings.dispatchProfiles[mode];
  const agent = input.agent ?? defaults?.agent ?? lead.session.agent;
  const target = input.deviceId ?? lead.session.device?.id;
  const local = target && (await host.listDevices()).find((device) => device.local)?.id;
  const deviceId = target === local ? undefined : target;
  let cwd = input.cwd ?? lead.session.cwd;
  if (!deviceId) {
    if (!isAbsolute(cwd)) throw new PierError('invalid_directory', '请指定绝对工作目录。');
    try {
      cwd = realpathSync(cwd);
    } catch {
      throw new PierError('invalid_directory', '工作目录不存在或不可访问。');
    }
    host.authorizeDirectory?.(cwd);
  }

  // Providers belong to a runtime on one device, and effort belongs to a model.
  const leadDevice = lead.session.device?.id;
  const sameRuntime =
    agent === lead.session.agent && deviceId === (leadDevice === local ? undefined : leadDevice);
  const inherited = sameRuntime ? lead.replySelection : undefined;
  const provider = sameRuntime
    ? (lead.provider ?? lead.session.provider ?? inherited?.provider)
    : undefined;
  const explicit: ReplySettings = input.settings ?? {};
  const compatible = !explicit.provider || explicit.provider === (provider ?? 'native');
  const profile =
    compatible && agent === (defaults?.agent ?? lead.session.agent) ? defaults : undefined;
  const reply: ReplySettings = { ...explicit };
  if (!reply.provider && provider) reply.provider = provider;
  if (compatible) {
    const model = explicit.model ?? profile?.model ?? inherited?.model;
    if (model) reply.model = model;
    const effort =
      (!profile?.model || profile.model === model ? profile?.effort : undefined) ??
      (inherited?.model === model ? inherited?.effort : undefined);
    if (!reply.effort && effort) reply.effort = effort;
  }

  const capability = await host.creationCapabilities(agent, deviceId);
  if (input.pierMcp && !capability.pierMcp) {
    throw new PierError('pier_mcp_unavailable', '此来源不支持在新会话中接入 Pier MCP。', 409);
  }
  const modes = await host.permissionModes(agent, deviceId);
  const leadCeiling = lead.replySelection?.permissionMode;
  if (
    explicit.permissionMode &&
    leadCeiling &&
    !isPermissionModeWithinCeiling(explicit.permissionMode, leadCeiling)
  ) {
    throw new PierError(
      'permission_locked',
      '派发请求的权限模式不能高于主控会话当前权限上限。',
      403,
    );
  }
  const sourceMode = explicit.permissionMode ?? leadCeiling;
  if (
    mode !== 'work' ||
    isReadOnlyPermissionMode(sourceMode) ||
    isReadOnlyPermissionMode(leadCeiling)
  ) {
    const ceiling =
      mode === 'work'
        ? (sourceMode ?? leadCeiling ?? 'read-only')
        : mode === 'plan'
          ? 'plan'
          : 'read-only';
    const permission = resolvePermissionModeForCeiling(ceiling, modes);
    if (!permission)
      throw new PierError('permission_mode_unavailable', '目标运行时不支持只读权限。', 409);
    reply.permissionMode = permission;
  } else if (explicit.permissionMode) {
    if (!modes.some(({ id }) => id === explicit.permissionMode)) {
      throw new PierError('permission_mode_unavailable', '目标运行时不支持此权限模式。', 409);
    }
  } else {
    const inheritedMode = leadCeiling
      ? resolvePermissionModeForCeiling(leadCeiling, modes)
      : resolveInheritedPermissionMode(sourceMode, modes);
    if (inheritedMode) reply.permissionMode = inheritedMode;
  }

  const readOnly = isReadOnlyPermissionMode(
    reply.permissionMode ?? modes.find((m) => m.isDefault)?.id,
  );
  const pierMcp: PierMcpAccess | undefined = capability.pierMcp
    ? readOnly
      ? 'read'
      : (input.pierMcp ?? 'read-write')
    : undefined;
  const checkout = prepareWorktree({
    cwd,
    mode,
    worktree: input.worktree ?? 'auto',
    baseBranch: input.baseBranch,
    worktreeBase,
    readOnly,
    remote: Boolean(deviceId),
    authorizeDirectory: host.authorizeDirectory,
  });
  return { agent, deviceId, settings: reply, pierMcp, ...checkout };
}
