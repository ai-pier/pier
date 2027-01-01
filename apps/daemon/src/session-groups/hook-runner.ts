import {
  PierError,
  type SessionGroup,
  type SessionGroupDissolvedContext,
  type SessionGroupSwitchHook,
} from '@ai-pier/core';
import type { SessionGroupSyncIntent } from '../storage/session-groups-types.ts';

export interface RegisteredSwitchHook {
  readonly pluginId: string;
  readonly hook: SessionGroupSwitchHook;
}

export async function runSessionGroupBeforeSwitchHooks(
  hooks: readonly RegisteredSwitchHook[],
  ctx: {
    group: SessionGroup;
    fromSessionId: string;
    toSessionId: string;
    reason?: string;
    requestId?: string;
    authRequest?: unknown;
    internalSystem?: boolean;
  },
  logWarn?: (fields: Record<string, unknown>, message: string) => void,
): Promise<void> {
  for (const { pluginId, hook } of [...hooks]) {
    if (typeof hook.beforeSwitch !== 'function') continue;
    try {
      await hook.beforeSwitch({
        groupId: ctx.group.groupId,
        fromSessionId: ctx.fromSessionId,
        toSessionId: ctx.toSessionId,
        group: ctx.group,
        ...(ctx.reason ? { reason: ctx.reason } : {}),
        ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
        ...(ctx.authRequest !== undefined ? { authRequest: ctx.authRequest } : {}),
        ...(ctx.internalSystem !== undefined ? { internalSystem: ctx.internalSystem } : {}),
      });
    } catch (error) {
      if (error instanceof PierError) throw error;
      logWarn?.(
        {
          pluginId,
          groupId: ctx.group.groupId,
          error: error instanceof Error ? error.message : String(error),
        },
        'pier.session_groups.before_switch_hook_failed',
      );
      throw new PierError(
        'session_group_switch_rejected',
        error instanceof Error ? error.message : '会话组切换被扩展钩子拒绝。',
        409,
      );
    }
  }
}

export async function dispatchSessionGroupSyncIntent(
  hooks: readonly RegisteredSwitchHook[],
  intent: SessionGroupSyncIntent,
  logWarn?: (fields: Record<string, unknown>, message: string) => void,
): Promise<boolean> {
  let allSucceeded = true;
  if (intent.eventKind === 'switched') {
    if (!intent.toSessionId || !intent.previousGroup || !intent.nextGroup) {
      return true;
    }
    for (const { pluginId, hook } of [...hooks]) {
      if (typeof hook.onSwitched !== 'function') continue;
      try {
        await hook.onSwitched({
          groupId: intent.groupId,
          fromSessionId: intent.fromSessionId,
          toSessionId: intent.toSessionId,
          group: intent.previousGroup,
          nextGroup: intent.nextGroup,
          operationId: intent.operationId,
          ...(intent.reason ? { reason: intent.reason } : {}),
          ...(intent.requestId ? { requestId: intent.requestId } : {}),
        });
      } catch (error) {
        allSucceeded = false;
        logWarn?.(
          {
            pluginId,
            groupId: intent.groupId,
            operationId: intent.operationId,
            error: error instanceof Error ? error.message : String(error),
          },
          'pier.session_groups.on_switched_hook_failed',
        );
      }
    }
    return allSucceeded;
  }

  const dissolvedCtx: SessionGroupDissolvedContext = {
    groupId: intent.groupId,
    removedSessionId: intent.removedSessionId ?? intent.fromSessionId,
    ...(intent.promotedSessionId ? { promotedSessionId: intent.promotedSessionId } : {}),
    previousMemberSessionIds: intent.memberSessionIds,
    previousActiveSessionId: intent.previousActiveSessionId ?? intent.fromSessionId,
    ...(intent.reason ? { reason: intent.reason } : {}),
    operationId: intent.operationId,
  };
  for (const { pluginId, hook } of [...hooks]) {
    if (typeof hook.onDissolved !== 'function') continue;
    try {
      await hook.onDissolved(dissolvedCtx);
    } catch (error) {
      allSucceeded = false;
      logWarn?.(
        {
          pluginId,
          groupId: intent.groupId,
          operationId: intent.operationId,
          error: error instanceof Error ? error.message : String(error),
        },
        'pier.session_groups.on_dissolved_hook_failed',
      );
    }
  }
  return allSucceeded;
}
