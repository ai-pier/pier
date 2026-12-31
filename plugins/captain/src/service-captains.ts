import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PierError, type Agent, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { captureRecoverableSubject, resolveOwnerId } from './identity.ts';
import {
  DEFAULT_CAPTAIN_SCOPE,
  type CaptainInstance,
  type CaptainPolicyEntry,
  type CaptainScope,
} from './model.ts';
import { formatCaptainFirstTurnText } from './role-pointer.ts';
import type { SendCaptainMessageInput } from './schemas.ts';
import { normalizeCaptainScope } from './scope.ts';
import type { CaptainStore } from './store/contract.ts';

export interface StartCaptainInput {
  id?: string;
  name?: string;
  agent?: Agent;
  provider?: string;
  model?: string;
  cwd?: string;
  prompt?: string;
  requestId?: string;
  scope?: CaptainScope;
}

export interface StartCaptainResult {
  captain: CaptainInstance;
  sessionId: string;
  generation: number;
  receipt?: Receipt;
  replayed: boolean;
}

export class CaptainInstanceService {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;

  constructor(host: PierPluginServerHost, store: CaptainStore) {
    this.host = host;
    this.store = store;
  }

  private resolveDefaultAgent(): Agent {
    const roots = this.host.listRuntimeRoots();
    const first = roots[0]?.agent;
    if (first) return first;
    return 'codex';
  }

  private ensureCaptainCwd(captainId: string, requestedCwd?: string): string {
    if (requestedCwd?.trim()) return requestedCwd.trim();
    const dir = join(this.host.stateDir, 'plugins', 'captain', 'workspaces', captainId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  async startCaptain(req: unknown, input: StartCaptainInput): Promise<StartCaptainResult> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const subject = captureRecoverableSubject(this.host, req);
    const requestId = input.requestId ?? randomUUID();

    // Idempotent replay by requestId (guards double-click / retry).
    const existingGen = await this.store.getGenerationByRequestId(requestId);
    if (existingGen) {
      const existingCaptain = await this.store.getCaptain(
        workspaceId,
        ownerId,
        existingGen.captainId,
      );
      if (!existingCaptain) {
        throw new PierError('forbidden', '无权访问该船长实例。', 403);
      }
      const sessionId =
        existingGen.sessionId ??
        existingCaptain.sessionId ??
        this.host.readCreatedSessionId?.(requestId) ??
        '';
      return {
        captain: existingCaptain,
        sessionId,
        generation: existingGen.generation,
        replayed: true,
      };
    }

    const captainId = input.id?.trim() || `captain-${randomUUID().slice(0, 8)}`;
    const existing = await this.store.getCaptain(workspaceId, ownerId, captainId);
    if (existing && existing.sessionId) {
      return {
        captain: existing,
        sessionId: existing.sessionId,
        generation: existing.generation,
        replayed: true,
      };
    }

    const agent = input.agent ?? existing?.agent ?? this.resolveDefaultAgent();
    const cwd = this.ensureCaptainCwd(captainId, input.cwd ?? existing?.cwd);
    const generation = existing ? existing.generation + 1 : 1;
    const scope = normalizeCaptainScope(input.scope ?? existing?.scope ?? DEFAULT_CAPTAIN_SCOPE);

    const captain =
      existing ??
      (await this.store.createCaptain({
        workspaceId,
        ownerId,
        id: captainId,
        name: input.name?.trim() || '船长',
        agent,
        provider: input.provider,
        model: input.model,
        cwd,
        generation,
        scope,
      }));

    // Persist recoverable subject BEFORE creating restricted MCP session.
    await this.store.saveSubject(captain.id, subject);

    // Record generation before calling host.createSession so protection & crash recovery see it immediately.
    await this.store.createGeneration({
      captainId: captain.id,
      generation,
      createRequestId: requestId,
      state: 'starting',
    });

    const firstTurnText = formatCaptainFirstTurnText(input.prompt);
    const receipt = await this.host.createSession({
      agent,
      cwd,
      text: firstTurnText,
      requestId,
      restrictedMcp: true,
      pierMcp: 'read-write',
      request: req,
      ...((input.provider || input.model) && {
        settings: {
          ...(input.provider && { provider: input.provider }),
          ...(input.model && { model: input.model }),
        },
      }),
    });

    const sessionId = receipt.sessionId ?? this.host.readCreatedSessionId?.(requestId) ?? '';
    if (!sessionId) {
      await this.store.updateGeneration(captain.id, generation, { state: 'failed' });
      throw new PierError('captain_start_failed', '船长原生会话创建未返回有效 sessionId。', 502);
    }

    const seededAt = new Date().toISOString();
    await this.store.updateGeneration(captain.id, generation, {
      sessionId,
      state: 'active',
      seededAt,
    });

    const updated =
      (await this.store.updateCaptain(workspaceId, ownerId, captain.id, {
        sessionId,
        generation,
        agent,
        ...(input.provider !== undefined && { provider: input.provider }),
        ...(input.model !== undefined && { model: input.model }),
        cwd,
      })) ?? captain;

    // Record initial turn so any tools called in the first turn bind cleanly to a durable sourceTurnId.
    const initialTurnId = receipt.turnId ?? `turn-${requestId}`;
    await this.store.createTurn({
      id: randomUUID(),
      captainId: captain.id,
      generation,
      sourceTurnId: initialTurnId,
      inputRequestId: requestId,
      inputRef: input.prompt?.trim() || 'init',
      state: 'open',
    });

    // Ensure default captain preference is set for the first captain.
    const pref = await this.store.getPreference(workspaceId, ownerId);
    if (!pref?.defaultCaptainId) {
      await this.store.setDefaultCaptain(workspaceId, ownerId, captain.id);
    }

    return {
      captain: updated,
      sessionId,
      generation,
      receipt,
      replayed: false,
    };
  }

  /**
   * Sends a subsequent human message directly to the Captain session.
   * Invariant: ZERO bytes of prompt/pointer injection are added on subsequent turns.
   */
  async sendMessage(
    req: unknown,
    captainId: string,
    input: SendCaptainMessageInput,
  ): Promise<{ turnId?: string; requestId: string; receipt: Receipt }> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const captain = await this.store.getCaptain(workspaceId, ownerId, captainId);
    if (!captain) {
      throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    }
    if (!captain.sessionId) {
      throw new PierError('captain_not_started', '船长会话尚未启动。', 409);
    }

    const requestId = input.requestId ?? randomUUID();
    const subject = captureRecoverableSubject(this.host, req);
    await this.store.saveSubject(captain.id, subject);

    const text = input.text ?? '';
    const receipt = await this.host.requestAs<Receipt>(subject, {
      origin: 'human',
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(captain.sessionId)}/messages`,
      payload: {
        text,
        ...(input.images?.length && { images: input.images }),
        requestId,
      },
    });

    // Only native history can advance routing for queued messages. Replaying a
    // delivered request must not make its old turn the newest one.
    if (receipt.queued) return { requestId, receipt };
    if (receipt.replayedFromQueue) return { requestId, receipt, turnId: receipt.turnId };
    const sourceTurnId = receipt.turnId ?? `turn-${requestId}`;
    await this.store.createTurn({
      id: randomUUID(),
      captainId: captain.id,
      generation: captain.generation,
      sourceTurnId,
      inputRequestId: requestId,
      inputRef: text.trim() ? text.slice(0, 200) : 'session-turn',
      state: 'open',
    });

    return { turnId: sourceTurnId, requestId, receipt };
  }

  async updateCaptain(
    req: unknown,
    captainId: string,
    patch: {
      name?: string;
      enabled?: boolean;
      scope?: CaptainScope;
      setAsDefault?: boolean;
    },
  ): Promise<CaptainInstance> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const updated = await this.store.updateCaptain(workspaceId, ownerId, captainId, {
      ...(patch.name !== undefined && { name: patch.name.trim() }),
      ...(patch.enabled !== undefined && { enabled: patch.enabled }),
      ...(patch.scope !== undefined && { scope: normalizeCaptainScope(patch.scope) }),
    });
    if (!updated) {
      throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    }
    if (patch.setAsDefault) {
      await this.store.setDefaultCaptain(workspaceId, ownerId, updated.id);
    }
    return updated;
  }

  async deleteCaptain(req: unknown, captainId: string): Promise<void> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getCaptain(workspaceId, ownerId, captainId);
    if (!existing) {
      throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    }
    // Retire active generation so its session remains protected in captain_generations.
    if (existing.sessionId) {
      await this.store.updateGeneration(existing.id, existing.generation, {
        state: 'retired',
        retiredAt: new Date().toISOString(),
      });
    }
    await this.store.deleteCaptain(workspaceId, ownerId, captainId);
    const pref = await this.store.getPreference(workspaceId, ownerId);
    if (pref?.defaultCaptainId === captainId) {
      const remaining = await this.store.listCaptains({ workspaceId, ownerId });
      await this.store.setDefaultCaptain(workspaceId, ownerId, remaining[0]?.id ?? null);
    }
  }

  async updateMatterExclusion(
    req: unknown,
    captainId: string,
    matterId: string,
    mode: 'mute' | 'unmute' | 'isolate' | 'unisolate',
  ): Promise<CaptainInstance> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const captain = await this.store.getCaptain(workspaceId, ownerId, captainId);
    if (!captain) {
      throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    }
    const excludeSet = new Set(captain.scope.excludeGroupIds);
    const isolatedSet = new Set(captain.scope.isolatedGroupIds);
    if (mode === 'mute') excludeSet.add(matterId);
    else if (mode === 'unmute') excludeSet.delete(matterId);
    else if (mode === 'isolate') isolatedSet.add(matterId);
    else if (mode === 'unisolate') isolatedSet.delete(matterId);

    const updated = await this.store.updateCaptain(workspaceId, ownerId, captainId, {
      scope: {
        ...captain.scope,
        excludeGroupIds: [...excludeSet],
        isolatedGroupIds: [...isolatedSet],
      },
    });
    return updated!;
  }

  async listPolicies(req: unknown, captainId: string): Promise<CaptainPolicyEntry[]> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const captain = await this.store.getCaptain(workspaceId, ownerId, captainId);
    if (!captain) throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    return this.store.listPolicies(captain.id);
  }

  async upsertPolicy(
    req: unknown,
    captainId: string,
    key: string,
    value: string,
  ): Promise<CaptainPolicyEntry> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const captain = await this.store.getCaptain(workspaceId, ownerId, captainId);
    if (!captain) throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    const entry = await this.store.upsertPolicy(captain.id, key, value);
    await this.store.updateCaptain(workspaceId, ownerId, captain.id, {
      policyRevision: captain.policyRevision + 1,
    });
    return entry;
  }

  async deletePolicy(req: unknown, captainId: string, key: string): Promise<boolean> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const captain = await this.store.getCaptain(workspaceId, ownerId, captainId);
    if (!captain) throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    return this.store.deletePolicy(captain.id, key);
  }
}
