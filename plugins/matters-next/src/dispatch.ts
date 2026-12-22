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
import type { RoutingDecision } from '@ai-pier/core/routing';
import type { MatterSettings } from './model.ts';
import type { dispatchSchema } from './schemas.ts';
import { prepareWorktree } from './worktree.ts';

const nonInheritableEfforts = new Set(['xhigh', 'max', 'ultra', 'persistent']);

export async function resolveDispatch(
  host: PierPluginServerHost,
  input: z.infer<typeof dispatchSchema>,
  settings: MatterSettings,
  lead: Awaited<ReturnType<PierPluginServerHost['readSessionConfiguration']>>,
  worktreeBase?: string,
  options?: {
    request?: unknown;
    ancestorScopeIds?: readonly string[];
  },
) {
  const mode = input.mode ?? 'work';
  const defaults = settings.dispatchProfiles[mode];
  const explicit: ReplySettings = input.settings ?? {};
  const explicitSelection = {
    ...(input.agent && { agent: input.agent }),
    ...(explicit.provider && { provider: explicit.provider }),
    ...(explicit.model && { model: explicit.model }),
    ...(explicit.effort && { effort: explicit.effort }),
    ...(explicit.permissionMode && { permissionMode: explicit.permissionMode }),
  };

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

  const leadDevice = lead.session.device?.id;
  const leadDeviceNormalized = leadDevice === local ? undefined : leadDevice;
  const leadProvider = lead.provider ?? lead.session.provider ?? lead.replySelection?.provider;
  const sameDevice = deviceId === leadDeviceNormalized;
  const inheritedHint = sameDevice
    ? {
        agent: lead.session.agent,
        ...(leadProvider && { provider: leadProvider }),
        ...(lead.replySelection?.model && { model: lead.replySelection.model }),
      }
    : undefined;

  // Resolve routing before merging so explicit inputs stay separated from
  // unspecified fields, and supervisor `xhigh` effort is never implicitly copied.
  let routed: RoutingDecision | undefined;
  if (host.resolveRoute) {
    const decision = await host.resolveRoute(options?.request, {
      operation: 'create',
      role: mode,
      explicit: explicitSelection,
      ...(defaults && {
        rolePreset: {
          ...(defaults.agent && { agent: defaults.agent }),
          ...(defaults.model && { model: defaults.model }),
          ...(defaults.effort && { effort: defaults.effort }),
        },
      }),
      ...(inheritedHint && { inherited: inheritedHint }),
      target: {
        ...(deviceId && { deviceId }),
        cwd,
      },
      scope: 'matter',
      scopeId: input.matterId,
      ancestorScopeIds: options?.ancestorScopeIds,
    });
    if (decision.status === 'recommended') {
      routed = decision;
    } else if (decision.status === 'needs_observation') {
      throw new PierError(
        'needs_observation',
        decision.observationHint ?? '配额状态未验证或已过期，请刷新配额后再派发。',
        409,
      );
    } else if (decision.status === 'blocked' && decision.reasons[0] !== 'no_available_channel') {
      const code = decision.reasons[0] ?? 'route_blocked';
      const status = code === 'route_forbidden' ? 403 : 409;
      throw new PierError(code, decision.blockedReason ?? '路由约束阻塞派发。', status);
    }
  }

  const hasRouted = routed?.status === 'recommended' && Boolean(routed.agent);
  const agent =
    input.agent ?? (hasRouted ? routed!.agent : undefined) ?? defaults?.agent ?? lead.session.agent;

  const reply: ReplySettings = {};
  if (hasRouted && routed?.settings) {
    if (routed.settings.provider) reply.provider = routed.settings.provider;
    if (routed.settings.model) reply.model = routed.settings.model;
    if (routed.settings.effort) reply.effort = routed.settings.effort;
    Object.assign(reply, explicit);
  } else {
    // Providers belong to a runtime on one device, and effort belongs to a model.
    const sameRuntime = agent === lead.session.agent && sameDevice;
    const inherited = sameRuntime ? lead.replySelection : undefined;
    const provider = sameRuntime ? leadProvider : undefined;
    const compatible = !explicit.provider || explicit.provider === (provider ?? 'native');
    const profile =
      compatible && agent === (defaults?.agent ?? lead.session.agent) ? defaults : undefined;
    Object.assign(reply, explicit);
    if (!reply.provider && provider) reply.provider = provider;
    if (compatible) {
      const model = explicit.model ?? profile?.model ?? inherited?.model;
      if (model) reply.model = model;
      const profileEffort =
        !profile?.model || profile.model === model ? profile?.effort : undefined;
      const safeInheritedEffort =
        !explicit.model &&
        inherited?.model === model &&
        inherited?.effort &&
        !nonInheritableEfforts.has(inherited.effort)
          ? inherited.effort
          : undefined;
      const effort = profileEffort ?? safeInheritedEffort;
      if (!reply.effort && effort) reply.effort = effort;
    }
  }

  // Final hard-forbid verification before launching any child session.
  await host.assertDispatchRouteAllowed?.(options?.request, {
    role: mode,
    deviceId,
    cwd,
    agent,
    provider: reply.provider,
    model: reply.model,
    effort: reply.effort,
    scope: 'matter',
    scopeId: input.matterId,
    ancestorScopeIds: options?.ancestorScopeIds,
  });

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
