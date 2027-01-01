import {
  PierError,
  SESSION_GROUP_LOGICAL_PREFIX,
  logicalTargetPrefixPattern,
  parseLogicalTarget,
  type LogicalTargetResolver,
  type Receipt,
  type SessionGroup,
  type SessionGroupCreateOrJoinInput,
  type SessionGroupDetachInput,
  type SessionGroupDetachResult,
  type SessionGroupHostService,
  type SessionGroupSwitchHook,
  type SessionGroupSwitchInput,
} from '@ai-pier/core';
import type { SessionGroupStorage } from '../storage/session-groups-types.ts';

export interface ResolvedLogicalTarget {
  readonly resolvedSessionId: string;
  readonly groupId?: string;
  readonly logicalTarget?: string;
  readonly isLogical: boolean;
  readonly reason?: string;
}

interface RegisteredSwitchHook {
  readonly pluginId: string;
  readonly hook: SessionGroupSwitchHook;
}

interface RegisteredLogicalResolver {
  readonly pluginId: string;
  readonly prefix: string;
  readonly resolver: LogicalTargetResolver;
}

export interface SessionGroupServiceDeps {
  readonly storage: SessionGroupStorage;
  readonly onGroupUpdated?: (group: SessionGroup) => void;
  readonly onGroupDeleted?: (groupId: string) => void;
  readonly logWarn?: (fields: Record<string, unknown>, message: string) => void;
}

export function annotateLogicalTargetReceipt(
  receipt: Receipt,
  resolved: ResolvedLogicalTarget,
): Receipt {
  if (!resolved.isLogical) return receipt;
  return {
    ...receipt,
    sessionId: receipt.sessionId ?? resolved.resolvedSessionId,
    resolvedSessionId: resolved.resolvedSessionId,
    ...(resolved.groupId ? { groupId: resolved.groupId } : {}),
    ...(resolved.logicalTarget ? { logicalTarget: resolved.logicalTarget } : {}),
  };
}

export class SessionGroupService implements SessionGroupHostService {
  private readonly storage: SessionGroupStorage;
  private readonly onGroupUpdated?: (group: SessionGroup) => void;
  private readonly onGroupDeleted?: (groupId: string) => void;
  private readonly logWarn?: (fields: Record<string, unknown>, message: string) => void;
  private readonly switchHooks: RegisteredSwitchHook[] = [];
  private readonly targetResolvers = new Map<string, RegisteredLogicalResolver>();

  constructor(deps: SessionGroupServiceDeps) {
    this.storage = deps.storage;
    this.onGroupUpdated = deps.onGroupUpdated;
    this.onGroupDeleted = deps.onGroupDeleted;
    this.logWarn = deps.logWarn;
  }

  registerSwitchHook(pluginId: string, hook: SessionGroupSwitchHook): () => void {
    const entry: RegisteredSwitchHook = { pluginId, hook };
    this.switchHooks.push(entry);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const idx = this.switchHooks.indexOf(entry);
      if (idx >= 0) this.switchHooks.splice(idx, 1);
    };
  }

  registerLogicalTargetResolver(
    pluginId: string,
    rawPrefix: string,
    resolver: LogicalTargetResolver,
  ): () => void {
    const prefix = rawPrefix.trim().toLowerCase();
    if (!logicalTargetPrefixPattern.test(prefix)) {
      throw new PierError('invalid_request', `逻辑地址前缀格式无效：${rawPrefix}`, 400);
    }
    if (prefix === SESSION_GROUP_LOGICAL_PREFIX) {
      throw new PierError(
        'invalid_request',
        `逻辑地址前缀 "${SESSION_GROUP_LOGICAL_PREFIX}:" 为 Core 保留前缀，禁止覆写。`,
        400,
      );
    }
    const existing = this.targetResolvers.get(prefix);
    if (existing) {
      throw new PierError(
        'logical_target_prefix_conflict',
        `逻辑地址前缀 "${prefix}:" 已被插件 "${existing.pluginId}" 注册。`,
        409,
      );
    }
    const entry: RegisteredLogicalResolver = { pluginId, prefix, resolver };
    this.targetResolvers.set(prefix, entry);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.targetResolvers.get(prefix) === entry) {
        this.targetResolvers.delete(prefix);
      }
    };
  }

  rollbackPlugin(pluginId: string): void {
    for (let i = this.switchHooks.length - 1; i >= 0; i--) {
      if (this.switchHooks[i]?.pluginId === pluginId) {
        this.switchHooks.splice(i, 1);
      }
    }
    for (const [prefix, entry] of this.targetResolvers.entries()) {
      if (entry.pluginId === pluginId) {
        this.targetResolvers.delete(prefix);
      }
    }
  }

  async resolveTarget(rawTarget: string): Promise<ResolvedLogicalTarget> {
    const trimmed = rawTarget.trim();
    const parsed = parseLogicalTarget(trimmed);
    if (!parsed) {
      return { resolvedSessionId: trimmed, isLogical: false };
    }

    if (parsed.prefix === SESSION_GROUP_LOGICAL_PREFIX) {
      const group = await this.storage.getByGroupId(parsed.targetId);
      if (!group) {
        throw new PierError(
          'session_group_not_found',
          `逻辑会话组不存在：${parsed.targetId}`,
          404,
          undefined,
          { groupId: parsed.targetId, logicalTarget: parsed.raw },
        );
      }
      return {
        resolvedSessionId: group.activeSessionId,
        groupId: group.groupId,
        logicalTarget: parsed.raw,
        isLogical: true,
      };
    }

    const registered = this.targetResolvers.get(parsed.prefix);
    if (!registered) {
      throw new PierError(
        'logical_target_not_found',
        `未找到逻辑地址前缀 "${parsed.prefix}:" 对应的解析器。`,
        404,
        undefined,
        { logicalTarget: parsed.raw },
      );
    }

    let resolution: Awaited<ReturnType<LogicalTargetResolver>>;
    try {
      resolution = await registered.resolver(parsed.targetId, parsed.raw);
    } catch (error) {
      if (error instanceof PierError) throw error;
      this.logWarn?.(
        {
          pluginId: registered.pluginId,
          prefix: parsed.prefix,
          error: error instanceof Error ? error.message : String(error),
        },
        'pier.session_groups.logical_target_resolver_failed',
      );
      throw new PierError(
        'logical_target_resolve_failed',
        `解析逻辑地址 ${parsed.raw} 失败。`,
        502,
      );
    }

    const candidateId = resolution?.targetSessionId?.trim();
    if (!candidateId) {
      throw new PierError(
        'logical_target_not_found',
        `逻辑地址未匹配到可用会话：${parsed.raw}`,
        404,
        undefined,
        { logicalTarget: parsed.raw },
      );
    }

    // Converge to the group's single active session if the resolved session belongs to a group.
    const group =
      (resolution?.groupId ? await this.storage.getByGroupId(resolution.groupId) : undefined) ??
      (await this.storage.getBySessionId(candidateId));
    if (group) {
      return {
        resolvedSessionId: group.activeSessionId,
        groupId: group.groupId,
        logicalTarget: resolution?.logicalTarget || parsed.raw,
        isLogical: true,
        ...(resolution?.reason ? { reason: resolution.reason } : {}),
      };
    }

    return {
      resolvedSessionId: candidateId,
      ...(resolution?.groupId ? { groupId: resolution.groupId } : {}),
      logicalTarget: resolution?.logicalTarget || parsed.raw,
      isLogical: true,
      ...(resolution?.reason ? { reason: resolution.reason } : {}),
    };
  }

  async assertWritableSessionMember(
    sessionId: string,
    options?: { skipGroupActiveCheck?: boolean },
  ): Promise<void> {
    if (options?.skipGroupActiveCheck) return;
    const group = await this.storage.getBySessionId(sessionId);
    if (!group || group.activeSessionId === sessionId) return;
    throw new PierError(
      'session_group_inactive_member',
      '该会话在逻辑会话组中处于非活跃只读状态，请先无损交接切换后再发送，或改用逻辑组地址投递。',
      409,
      undefined,
      {
        groupId: group.groupId,
        activeSessionId: group.activeSessionId,
        sessionId,
      },
    );
  }

  private async runBeforeSwitchHooks(ctx: {
    group: SessionGroup;
    fromSessionId: string;
    toSessionId: string;
    reason?: string;
    requestId?: string;
  }): Promise<void> {
    for (const { pluginId, hook } of [...this.switchHooks]) {
      if (typeof hook.beforeSwitch !== 'function') continue;
      try {
        await hook.beforeSwitch({
          groupId: ctx.group.groupId,
          fromSessionId: ctx.fromSessionId,
          toSessionId: ctx.toSessionId,
          group: ctx.group,
          ...(ctx.reason ? { reason: ctx.reason } : {}),
          ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
        });
      } catch (error) {
        if (error instanceof PierError) throw error;
        this.logWarn?.(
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

  private async runOnSwitchedHooks(ctx: {
    previousGroup: SessionGroup;
    nextGroup: SessionGroup;
    fromSessionId: string;
    toSessionId: string;
    reason?: string;
    requestId?: string;
  }): Promise<void> {
    for (const { pluginId, hook } of [...this.switchHooks]) {
      if (typeof hook.onSwitched !== 'function') continue;
      try {
        await hook.onSwitched({
          groupId: ctx.nextGroup.groupId,
          fromSessionId: ctx.fromSessionId,
          toSessionId: ctx.toSessionId,
          group: ctx.previousGroup,
          nextGroup: ctx.nextGroup,
          ...(ctx.reason ? { reason: ctx.reason } : {}),
          ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
        });
      } catch (error) {
        this.logWarn?.(
          {
            pluginId,
            groupId: ctx.nextGroup.groupId,
            error: error instanceof Error ? error.message : String(error),
          },
          'pier.session_groups.on_switched_hook_failed',
        );
      }
    }
  }

  async getByGroupId(groupId: string): Promise<SessionGroup | undefined> {
    return this.storage.getByGroupId(groupId);
  }

  async getBySessionId(sessionId: string): Promise<SessionGroup | undefined> {
    return this.storage.getBySessionId(sessionId);
  }

  async list(): Promise<SessionGroup[]> {
    return this.storage.list();
  }

  async createOrJoin(input: SessionGroupCreateOrJoinInput): Promise<SessionGroup> {
    let switchInfo:
      | { previousGroup: SessionGroup; fromSessionId: string; toSessionId: string }
      | undefined;
    const group = await this.storage.createOrJoin({
      ...input,
      beforeCommit: async (ctx) => {
        switchInfo = {
          previousGroup: ctx.group,
          fromSessionId: ctx.fromSessionId,
          toSessionId: ctx.toSessionId,
        };
        await this.runBeforeSwitchHooks({
          group: ctx.group,
          fromSessionId: ctx.fromSessionId,
          toSessionId: ctx.toSessionId,
          reason: input.reason,
        });
      },
    });
    if (switchInfo) {
      await this.runOnSwitchedHooks({
        previousGroup: switchInfo.previousGroup,
        nextGroup: group,
        fromSessionId: switchInfo.fromSessionId,
        toSessionId: switchInfo.toSessionId,
        reason: input.reason,
      });
    }
    this.onGroupUpdated?.(group);
    return group;
  }

  async switchActive(
    groupId: string,
    toSessionId: string,
    options?: SessionGroupSwitchInput,
  ): Promise<SessionGroup> {
    let previousGroup: SessionGroup | undefined;
    const result = await this.storage.switchActive(groupId, toSessionId, {
      ...options,
      beforeCommit: async (ctx) => {
        previousGroup = ctx.group;
        await this.runBeforeSwitchHooks({
          group: ctx.group,
          fromSessionId: ctx.fromSessionId,
          toSessionId: ctx.toSessionId,
          reason: options?.reason,
          requestId: options?.requestId,
        });
      },
    });
    if (result.changed && previousGroup) {
      await this.runOnSwitchedHooks({
        previousGroup,
        nextGroup: result.group,
        fromSessionId: result.fromSessionId,
        toSessionId,
        reason: options?.reason,
        requestId: options?.requestId,
      });
      this.onGroupUpdated?.(result.group);
    }
    return result.group;
  }

  async detachMember(
    groupId: string,
    sessionId: string,
    options?: SessionGroupDetachInput & { preferredCandidateIds?: readonly string[] },
  ): Promise<SessionGroupDetachResult> {
    let promotionInfo:
      | { previousGroup: SessionGroup; fromSessionId: string; toSessionId: string }
      | undefined;
    const result = await this.storage.detachMember(groupId, sessionId, {
      ...options,
      beforeCommit: async (ctx) => {
        promotionInfo = {
          previousGroup: ctx.group,
          fromSessionId: ctx.fromSessionId,
          toSessionId: ctx.toSessionId,
        };
        await this.runBeforeSwitchHooks({
          group: ctx.group,
          fromSessionId: ctx.fromSessionId,
          toSessionId: ctx.toSessionId,
          reason: options?.reason ?? 'member_detached',
        });
      },
    });
    if (promotionInfo && result.group) {
      await this.runOnSwitchedHooks({
        previousGroup: promotionInfo.previousGroup,
        nextGroup: result.group,
        fromSessionId: promotionInfo.fromSessionId,
        toSessionId: promotionInfo.toSessionId,
        reason: options?.reason ?? 'member_detached',
      });
    }
    if (result.dissolved) {
      this.onGroupDeleted?.(groupId);
    } else if (result.group) {
      this.onGroupUpdated?.(result.group);
    }
    return result;
  }

  async handleSessionArchived(
    sessionId: string,
    preferredCandidateIds?: readonly string[],
  ): Promise<SessionGroupDetachResult | undefined> {
    const group = await this.storage.getBySessionId(sessionId);
    if (!group) return undefined;
    return this.detachMember(group.groupId, sessionId, {
      reason: 'member_archived',
      preferredCandidateIds,
    });
  }

  asHostService(): SessionGroupHostService {
    return {
      getByGroupId: (groupId) => this.getByGroupId(groupId),
      getBySessionId: (sessionId) => this.getBySessionId(sessionId),
      list: () => this.list(),
      createOrJoin: (input) => this.createOrJoin(input),
      switchActive: (groupId, toSessionId, options) =>
        this.switchActive(groupId, toSessionId, options),
      detachMember: (groupId, sessionId, options) => this.detachMember(groupId, sessionId, options),
    };
  }
}
