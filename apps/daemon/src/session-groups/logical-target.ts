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
import { annotateRedirectReceipt } from '../session-target-redirect.ts';
import {
  AsyncMutex,
  type SessionGroupBeforeCommitResult,
  type SessionGroupStorage,
} from '../storage/session-groups-types.ts';
import {
  SessionGroupDeliveryBarrier,
  groupGateKey,
  sessionGateKey,
  type DeliveryAdmissionHandle,
  type DeliveryAdmissionInput,
} from './delivery-barrier.ts';
import {
  collectExpectedSyncPluginIds,
  dispatchSessionGroupSyncIntent,
  runSessionGroupBeforeSwitchHooks,
  type RegisteredSwitchHook,
} from './hook-runner.ts';

export type { DeliveryAdmissionHandle, DeliveryAdmissionInput };

export interface ResolvedLogicalTarget {
  readonly resolvedSessionId: string;
  readonly groupId?: string;
  readonly logicalTarget?: string;
  readonly isLogical: boolean;
  readonly reason?: string;
}

export interface EffectiveTargetResolution {
  readonly resolvedLogical: ResolvedLogicalTarget;
  readonly targetSessionId: string;
  readonly groupId?: string;
  readonly redirected: boolean;
  readonly redirectReason?: string;
}

export interface SessionGroupDeletedNotification {
  readonly groupId: string;
  readonly previousActiveSessionId: string;
  readonly previousMemberSessionIds: readonly string[];
}

interface RegisteredLogicalResolver {
  readonly pluginId: string;
  readonly prefix: string;
  readonly resolver: LogicalTargetResolver;
}

export interface SessionGroupServiceDeps {
  readonly storage: SessionGroupStorage;
  readonly onGroupUpdated?: (group: SessionGroup) => void;
  readonly onGroupDeleted?: (deleted: SessionGroupDeletedNotification) => void;
  readonly logWarn?: (fields: Record<string, unknown>, message: string) => void;
}

export function annotateLogicalTargetReceipt(
  receipt: Receipt,
  resolved: ResolvedLogicalTarget,
  targetId = resolved.resolvedSessionId,
): Receipt {
  if (receipt.replayedFromQueue && receipt.resolvedSessionId) return receipt;
  const annotated = annotateRedirectReceipt(receipt, resolved.resolvedSessionId, targetId);
  if (!resolved.isLogical) return annotated;
  return {
    ...annotated,
    sessionId: receipt.sessionId ?? targetId,
    resolvedSessionId: targetId,
    ...(resolved.groupId ? { groupId: resolved.groupId } : {}),
    ...(resolved.logicalTarget ? { logicalTarget: resolved.logicalTarget } : {}),
  };
}

export class SessionGroupService implements SessionGroupHostService {
  private readonly storage: SessionGroupStorage;
  private readonly onGroupUpdated?: (group: SessionGroup) => void;
  private readonly onGroupDeleted?: (deleted: SessionGroupDeletedNotification) => void;
  private readonly logWarn?: (fields: Record<string, unknown>, message: string) => void;
  private readonly switchHooks: RegisteredSwitchHook[] = [];
  private readonly targetResolvers = new Map<string, RegisteredLogicalResolver>();
  private readonly barrier = new SessionGroupDeliveryBarrier();
  private readonly reconcileMutex = new AsyncMutex();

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
      if (trimmed.includes(':')) throw new PierError('invalid_request', '逻辑地址格式无效。', 400);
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

  /**
   * Resolve a target with an optional external succession redirector while enforcing that
   * whenever a session belongs to an active logical session group, the group's current
   * `activeSessionId` is the single source of truth and cannot be overridden by stale
   * external redirects.
   */
  async resolveEffectiveTarget(
    rawTarget: string,
    options?: {
      readonly allowExternalRedirect?: boolean;
      readonly resolveExternalRedirect?: (
        sessionId: string,
      ) => Promise<{ readonly targetSessionId: string; readonly reason?: string } | undefined>;
      readonly skipGroupActiveCheck?: boolean;
    },
  ): Promise<EffectiveTargetResolution> {
    const resolvedLogical = await this.resolveTarget(rawTarget);
    const baseId = resolvedLogical.resolvedSessionId;
    const group =
      (resolvedLogical.groupId
        ? await this.storage.getByGroupId(resolvedLogical.groupId)
        : undefined) ?? (await this.storage.getBySessionId(baseId));

    if (group) {
      if (resolvedLogical.isLogical) {
        return {
          resolvedLogical: {
            ...resolvedLogical,
            resolvedSessionId: group.activeSessionId,
            groupId: group.groupId,
          },
          targetSessionId: group.activeSessionId,
          groupId: group.groupId,
          redirected: false,
        };
      }
      if (group.activeSessionId !== baseId && !options?.skipGroupActiveCheck) {
        throw new PierError(
          'session_group_inactive_member',
          '该会话在逻辑会话组中处于非活跃只读状态，请先无损交接切换后再发送，或改用逻辑组地址投递。',
          409,
          undefined,
          {
            groupId: group.groupId,
            activeSessionId: group.activeSessionId,
            sessionId: baseId,
          },
        );
      }
      // Active member (or explicitly whitelisted inactive notice) stays authoritative on its group state.
      return {
        resolvedLogical,
        targetSessionId: baseId,
        groupId: group.groupId,
        redirected: false,
      };
    }

    if (options?.allowExternalRedirect && options.resolveExternalRedirect) {
      const redirected = await options.resolveExternalRedirect(baseId);
      if (redirected && redirected.targetSessionId !== baseId) {
        const redirectedGroup = await this.storage.getBySessionId(redirected.targetSessionId);
        if (
          redirectedGroup &&
          redirectedGroup.activeSessionId !== redirected.targetSessionId &&
          !options.skipGroupActiveCheck
        ) {
          throw new PierError(
            'session_group_inactive_member',
            '该会话在逻辑会话组中处于非活跃只读状态，请先无损交接切换后再发送，或改用逻辑组地址投递。',
            409,
            undefined,
            {
              groupId: redirectedGroup.groupId,
              activeSessionId: redirectedGroup.activeSessionId,
              sessionId: redirected.targetSessionId,
            },
          );
        }
        return {
          resolvedLogical,
          targetSessionId: redirected.targetSessionId,
          ...(redirectedGroup && { groupId: redirectedGroup.groupId }),
          redirected: true,
          ...(redirected.reason && { redirectReason: redirected.reason }),
        };
      }
    }

    return {
      resolvedLogical,
      targetSessionId: baseId,
      redirected: false,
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

  acquireDeliveryAdmission(input: DeliveryAdmissionInput): Promise<DeliveryAdmissionHandle> {
    return this.barrier.acquireDeliveryAdmission(input, {
      storage: this.storage,
      resolveTarget: (raw) => this.resolveTarget(raw),
    });
  }

  private runBeforeSwitchHooks(ctx: {
    group: SessionGroup;
    fromSessionId: string;
    toSessionId: string;
    reason?: string;
    requestId?: string;
    authRequest?: unknown;
    internalSystem?: boolean;
  }): Promise<SessionGroupBeforeCommitResult> {
    return runSessionGroupBeforeSwitchHooks(this.switchHooks, ctx, this.logWarn);
  }

  /**
   * Replay all durable pending cross-module sync intents in strict per-group FIFO order.
   * Marks an intent completed only after every expected and registered consumer succeeds.
   * If an intent fails or an expected plugin is absent, all subsequent intents for the same
   * group are strictly blocked so later transitions can never overtake earlier unfinished ones.
   */
  async reconcilePendingSyncIntents(groupId?: string): Promise<number> {
    return this.reconcileMutex.run(async () => {
      const pending = await this.storage.listPendingSyncIntents(groupId);
      const blockedGroupIds = new Set<string>();
      let completedCount = 0;
      for (const intent of pending) {
        if (blockedGroupIds.has(intent.groupId)) {
          continue;
        }
        const outcome = await dispatchSessionGroupSyncIntent(
          this.switchHooks,
          intent,
          this.logWarn,
        );
        if (outcome.allCompleted) {
          await this.storage.markSyncIntentCompleted(intent.operationId);
          completedCount += 1;
        } else {
          if (outcome.newlyCompleted) {
            await this.storage.updateSyncIntentCompletedPlugins(
              intent.operationId,
              outcome.completedPluginIds,
            );
          }
          blockedGroupIds.add(intent.groupId);
        }
      }
      return completedCount;
    });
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
    const candidateSessionIds = new Set<string>();
    const addCandidateSession = (raw?: string) => {
      const trimmed = raw?.trim();
      if (trimmed) candidateSessionIds.add(trimmed);
    };
    addCandidateSession(input.activeSessionId);
    addCandidateSession(input.activateSessionId);
    for (const sid of input.memberSessionIds) addCandidateSession(sid);

    const gateKeys = new Set<string>();
    for (const sid of candidateSessionIds) gateKeys.add(sessionGateKey(sid));
    if (input.groupId?.trim()) gateKeys.add(groupGateKey(input.groupId));

    const discoveredGroups: SessionGroup[] = [];
    const byId = input.groupId?.trim() ? await this.storage.getByGroupId(input.groupId) : undefined;
    if (byId) discoveredGroups.push(byId);
    const knownMembers = new Set(byId?.memberSessionIds ?? []);
    const remainingToLookup = [...candidateSessionIds].filter((sid) => !knownMembers.has(sid));
    if (remainingToLookup.length > 0) {
      const found = await Promise.all(
        remainingToLookup.map((sid) => this.storage.getBySessionId(sid)),
      );
      for (const grp of found) {
        if (grp) discoveredGroups.push(grp);
      }
    }
    for (const grp of discoveredGroups) {
      await this.reconcilePendingSyncIntents(grp.groupId);
      gateKeys.add(groupGateKey(grp.groupId));
      for (const memberSid of grp.memberSessionIds) {
        gateKeys.add(sessionGateKey(memberSid));
      }
    }

    const expectedSwitchedPluginIds = collectExpectedSyncPluginIds(this.switchHooks, 'switched');
    const group = await this.barrier.withSortedGates([...gateKeys], () =>
      this.storage.createOrJoin({
        ...input,
        expectedSwitchedPluginIds,
        beforeCommit: (ctx) =>
          this.runBeforeSwitchHooks({
            group: ctx.group,
            fromSessionId: ctx.fromSessionId,
            toSessionId: ctx.toSessionId,
            reason: input.reason,
            requestId: input.requestId,
            authRequest: input.authRequest,
            internalSystem: input.internalSystem,
          }),
      }),
    );
    await this.reconcilePendingSyncIntents(group.groupId);
    this.onGroupUpdated?.(group);
    return group;
  }

  async switchActive(
    groupId: string,
    toSessionId: string,
    options?: SessionGroupSwitchInput,
  ): Promise<SessionGroup> {
    const cleanGroupId = groupId.trim();
    await this.reconcilePendingSyncIntents(cleanGroupId);
    const existing = await this.storage.getByGroupId(cleanGroupId);
    const gateKeys = [
      groupGateKey(cleanGroupId),
      ...(toSessionId.trim() ? [sessionGateKey(toSessionId)] : []),
      ...(existing ? existing.memberSessionIds.map(sessionGateKey) : []),
    ];
    const expectedSwitchedPluginIds = collectExpectedSyncPluginIds(this.switchHooks, 'switched');
    const result = await this.barrier.withSortedGates(gateKeys, () =>
      this.storage.switchActive(groupId, toSessionId, {
        ...options,
        expectedSwitchedPluginIds,
        beforeCommit: (ctx) =>
          this.runBeforeSwitchHooks({
            group: ctx.group,
            fromSessionId: ctx.fromSessionId,
            toSessionId: ctx.toSessionId,
            reason: options?.reason,
            requestId: options?.requestId,
            authRequest: options?.authRequest,
            internalSystem: options?.internalSystem,
          }),
      }),
    );
    await this.reconcilePendingSyncIntents(result.group.groupId);
    if (result.changed) {
      this.onGroupUpdated?.(result.group);
    }
    return result.group;
  }

  async detachMember(
    groupId: string,
    sessionId: string,
    options?: SessionGroupDetachInput,
  ): Promise<SessionGroupDetachResult> {
    const cleanGroupId = groupId.trim();
    await this.reconcilePendingSyncIntents(cleanGroupId);
    const existing = await this.storage.getByGroupId(cleanGroupId);
    const gateKeys = [
      groupGateKey(cleanGroupId),
      ...(sessionId.trim() ? [sessionGateKey(sessionId)] : []),
      ...(options?.promoteSessionId?.trim() ? [sessionGateKey(options.promoteSessionId)] : []),
      ...(existing ? existing.memberSessionIds.map(sessionGateKey) : []),
    ];
    const expectedSwitchedPluginIds = collectExpectedSyncPluginIds(this.switchHooks, 'switched');
    const expectedDissolvedPluginIds = collectExpectedSyncPluginIds(this.switchHooks, 'dissolved');
    const result = await this.barrier.withSortedGates(gateKeys, () =>
      this.storage.detachMember(groupId, sessionId, {
        ...options,
        expectedSwitchedPluginIds,
        expectedDissolvedPluginIds,
        beforeCommit: (ctx) =>
          this.runBeforeSwitchHooks({
            group: ctx.group,
            fromSessionId: ctx.fromSessionId,
            toSessionId: ctx.toSessionId,
            reason: options?.reason ?? 'member_detached',
            requestId: options?.requestId,
            authRequest: options?.authRequest,
            internalSystem: options?.internalSystem,
          }),
      }),
    );
    await this.reconcilePendingSyncIntents(cleanGroupId);
    if (result.dissolved) {
      this.onGroupDeleted?.({
        groupId: result.previousGroup.groupId,
        previousActiveSessionId: result.previousGroup.activeSessionId,
        previousMemberSessionIds: result.previousGroup.memberSessionIds,
      });
    } else if (result.group) {
      this.onGroupUpdated?.(result.group);
    }
    return {
      dissolved: result.dissolved,
      ...(result.group ? { group: result.group } : {}),
      ...(result.promotedSessionId ? { promotedSessionId: result.promotedSessionId } : {}),
      removedSessionId: result.removedSessionId,
    };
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
