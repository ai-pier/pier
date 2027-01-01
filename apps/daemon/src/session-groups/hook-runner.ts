import {
  PierError,
  type SessionGroup,
  type SessionGroupDissolvedContext,
  type SessionGroupSwitchHook,
} from '@ai-pier/core';
import type {
  SessionGroupBeforeCommitResult,
  SessionGroupSyncIntent,
  SessionGroupSyncIntentKind,
} from '../storage/session-groups-types.ts';

export interface RegisteredSwitchHook {
  readonly pluginId: string;
  readonly hook: SessionGroupSwitchHook;
}

export interface DispatchSyncIntentResult {
  readonly allCompleted: boolean;
  readonly completedPluginIds: readonly string[];
  readonly newlyCompleted: boolean;
}

export function collectExpectedSyncPluginIds(
  hooks: readonly RegisteredSwitchHook[],
  eventKind: SessionGroupSyncIntentKind,
): string[] {
  const seen = new Set<string>();
  for (const { pluginId, hook } of hooks) {
    const hasHandler =
      eventKind === 'switched'
        ? typeof hook.onSwitched === 'function'
        : typeof hook.onDissolved === 'function';
    if (hasHandler && pluginId.trim()) {
      seen.add(pluginId.trim());
    }
  }
  return [...seen];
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
): Promise<SessionGroupBeforeCommitResult> {
  const authorizedScopesByPlugin: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const { pluginId, hook } of [...hooks]) {
    if (typeof hook.beforeSwitch !== 'function') continue;
    try {
      const result = await hook.beforeSwitch({
        groupId: ctx.group.groupId,
        fromSessionId: ctx.fromSessionId,
        toSessionId: ctx.toSessionId,
        group: ctx.group,
        ...(ctx.reason ? { reason: ctx.reason } : {}),
        ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
        ...(ctx.authRequest !== undefined ? { authRequest: ctx.authRequest } : {}),
        ...(ctx.internalSystem !== undefined ? { internalSystem: ctx.internalSystem } : {}),
      });
      if (
        result &&
        typeof result === 'object' &&
        result.authorizedScope &&
        typeof result.authorizedScope === 'object' &&
        !Array.isArray(result.authorizedScope)
      ) {
        authorizedScopesByPlugin[pluginId] = result.authorizedScope;
      }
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
  return Object.keys(authorizedScopesByPlugin).length > 0 ? { authorizedScopesByPlugin } : {};
}

export async function dispatchSessionGroupSyncIntent(
  hooks: readonly RegisteredSwitchHook[],
  intent: SessionGroupSyncIntent,
  logWarn?: (fields: Record<string, unknown>, message: string) => void,
): Promise<DispatchSyncIntentResult> {
  const completedSet = new Set(intent.completedPluginIds ?? []);
  if (
    intent.eventKind === 'switched' &&
    (!intent.toSessionId || !intent.previousGroup || !intent.nextGroup)
  ) {
    return {
      allCompleted: true,
      completedPluginIds: [...completedSet],
      newlyCompleted: false,
    };
  }

  const hooksByPlugin = new Map<string, RegisteredSwitchHook[]>();
  for (const entry of [...hooks]) {
    const hasHandler =
      intent.eventKind === 'switched'
        ? typeof entry.hook.onSwitched === 'function'
        : typeof entry.hook.onDissolved === 'function';
    if (!hasHandler) continue;
    const list = hooksByPlugin.get(entry.pluginId);
    if (list) list.push(entry);
    else hooksByPlugin.set(entry.pluginId, [entry]);
  }

  // Strictly dispatch to the persisted expected consumer set when recorded (P0-1) so plugins
  // that were disabled during `beforeSwitch` are never pulled into replaying an un-prechecked intent.
  const targetPluginIds =
    intent.expectedPluginIds !== undefined
      ? new Set<string>(intent.expectedPluginIds)
      : new Set<string>(hooksByPlugin.keys());

  const dissolvedCtx: SessionGroupDissolvedContext | undefined =
    intent.eventKind === 'dissolved'
      ? {
          groupId: intent.groupId,
          removedSessionId: intent.removedSessionId ?? intent.fromSessionId,
          ...(intent.promotedSessionId ? { promotedSessionId: intent.promotedSessionId } : {}),
          previousMemberSessionIds: intent.memberSessionIds,
          previousActiveSessionId: intent.previousActiveSessionId ?? intent.fromSessionId,
          ...(intent.reason ? { reason: intent.reason } : {}),
          operationId: intent.operationId,
        }
      : undefined;

  let allCompleted = true;
  let newlyCompleted = false;

  for (const pluginId of targetPluginIds) {
    if (completedSet.has(pluginId)) continue;
    const pluginHooks = hooksByPlugin.get(pluginId);
    if (!pluginHooks || pluginHooks.length === 0) {
      allCompleted = false;
      logWarn?.(
        {
          pluginId,
          groupId: intent.groupId,
          operationId: intent.operationId,
          eventKind: intent.eventKind,
        },
        'pier.session_groups.expected_sync_plugin_absent',
      );
      continue;
    }

    let pluginSucceeded = true;
    for (const { hook } of pluginHooks) {
      try {
        if (intent.eventKind === 'switched') {
          const authorizedScope = intent.authorizedScopesByPlugin?.[pluginId];
          await hook.onSwitched!({
            groupId: intent.groupId,
            fromSessionId: intent.fromSessionId,
            toSessionId: intent.toSessionId!,
            group: intent.previousGroup!,
            nextGroup: intent.nextGroup!,
            operationId: intent.operationId,
            ...(intent.reason ? { reason: intent.reason } : {}),
            ...(intent.requestId ? { requestId: intent.requestId } : {}),
            ...(authorizedScope !== undefined ? { authorizedScope } : {}),
          });
        } else {
          await hook.onDissolved!(dissolvedCtx!);
        }
      } catch (error) {
        pluginSucceeded = false;
        allCompleted = false;
        logWarn?.(
          {
            pluginId,
            groupId: intent.groupId,
            operationId: intent.operationId,
            error: error instanceof Error ? error.message : String(error),
          },
          intent.eventKind === 'switched'
            ? 'pier.session_groups.on_switched_hook_failed'
            : 'pier.session_groups.on_dissolved_hook_failed',
        );
      }
    }
    if (pluginSucceeded) {
      completedSet.add(pluginId);
      newlyCompleted = true;
    }
  }

  return {
    allCompleted,
    completedPluginIds: [...completedSet],
    newlyCompleted,
  };
}
