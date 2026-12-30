import { randomUUID } from 'node:crypto';
import { PierError, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { isInboxItemAuthorized, loadRequestAclContext } from './acl-filter.ts';
import type { CaptainEventPublisher } from './events.ts';
import { captureRecoverableSubject, resolveOwnerId } from './identity.ts';
import type { CaptainInboxItem } from './model.ts';
import { evaluateCaptainScope } from './scope.ts';
import type { CaptainStore } from './store/contract.ts';

export class CaptainInboxService {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;
  private readonly events: CaptainEventPublisher;

  constructor(deps: {
    host: PierPluginServerHost;
    store: CaptainStore;
    events: CaptainEventPublisher;
  }) {
    this.host = deps.host;
    this.store = deps.store;
    this.events = deps.events;
  }

  /**
   * Inline reply directly to the originating Matter lead session (`origin: 'human'`).
   * Hard invariant: ZERO interaction with the Captain session, ZERO Captain turns or model calls.
   */
  async replyToItem(
    req: unknown,
    itemId: string,
    input: { text: string; expectedVersion: number; requestId?: string },
  ): Promise<{ item: CaptainInboxItem; receipt: Receipt }> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getInboxItem(itemId);
    if (!existing || existing.ownerId !== ownerId) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const captain = await this.store.getCaptain(workspaceId, ownerId, existing.captainId);
    if (!captain) {
      throw new PierError('forbidden', '无权操作该待拍板条目。', 403);
    }

    // Verify target matter has not been isolated.
    const scopeDecision = evaluateCaptainScope(
      captain.scope,
      existing.matterId,
      [],
      captain.scopeCorrupted,
    );
    if (scopeDecision.isolated) {
      throw new PierError('matter_isolated', '该事项已被完全隔离，禁止原地回复。', 403);
    }

    // Verify the originating session is still the valid lead (never silently redirect to another session).
    if (typeof this.host.readSessionTopology === 'function') {
      const topology = await this.host.readSessionTopology({ request: req });
      const currentTopo = topology.get(existing.sessionId);
      if (
        !currentTopo ||
        currentTopo.groupId !== existing.matterId ||
        currentTopo.role !== 'lead'
      ) {
        throw new PierError(
          'lead_session_changed',
          '原事项主控已变更或失效，请前往事项确认后再回复。',
          409,
        );
      }
    }

    // Verify caller has reply permission on target session.
    const allowed = await this.host.authorizeSession(req, 'reply', existing.sessionId);
    if (!allowed) {
      throw new PierError('session_access_denied', '无权向该事项主控发送回复。', 403);
    }

    const requestId = input.requestId ?? randomUUID();
    const claimed = await this.store.claimInboxReply(
      existing.id,
      captain.id,
      input.expectedVersion,
      requestId,
    );
    if (!claimed) {
      throw new PierError('version_conflict', '该待拍板条目已被处理或版本冲突。', 409);
    }

    const subject = captureRecoverableSubject(this.host, req);
    const receipt = await this.host.requestAs<Receipt>(subject, {
      origin: 'human',
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(existing.sessionId)}/messages`,
      payload: {
        text: input.text,
        requestId,
      },
    });

    const replied =
      (await this.store.updateInboxState(claimed.id, captain.id, claimed.version, {
        state: 'replied',
        replyRequestId: requestId,
      })) ?? claimed;

    await this.events.emit({
      type: 'inbox.updated',
      ownerId,
      resourceId: replied.id,
      sessionId: existing.sessionId,
      payload: {
        captainId: captain.id,
        itemId: replied.id,
        matterId: replied.matterId,
        state: replied.state,
      },
    });

    return { item: replied, receipt };
  }

  async snoozeItem(
    req: unknown,
    itemId: string,
    input: { until?: string; durationMinutes?: number; expectedVersion: number },
  ): Promise<CaptainInboxItem> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getInboxItem(itemId);
    if (!existing || existing.ownerId !== ownerId) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const captain = await this.store.getCaptain(workspaceId, ownerId, existing.captainId);
    const acl = await loadRequestAclContext(this.host, req);
    if (
      !(await isInboxItemAuthorized({ acl, captain, item: existing, checkMutedForOpen: false }))
    ) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const snoozeUntil =
      input.until ?? new Date(Date.now() + (input.durationMinutes ?? 60) * 60_000).toISOString();
    const updated = await this.store.updateInboxState(
      existing.id,
      existing.captainId,
      input.expectedVersion,
      {
        state: 'snoozed',
        snoozeUntil,
      },
    );
    if (!updated) {
      throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);
    }
    await this.events.emit({
      type: 'inbox.updated',
      ownerId,
      resourceId: updated.id,
      payload: {
        captainId: updated.captainId,
        itemId: updated.id,
        matterId: updated.matterId,
        state: updated.state,
      },
    });
    return updated;
  }

  async dismissItem(
    req: unknown,
    itemId: string,
    expectedVersion: number,
  ): Promise<CaptainInboxItem> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const existing = await this.store.getInboxItem(itemId);
    if (!existing || existing.ownerId !== ownerId) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const captain = await this.store.getCaptain(workspaceId, ownerId, existing.captainId);
    const acl = await loadRequestAclContext(this.host, req);
    if (
      !(await isInboxItemAuthorized({ acl, captain, item: existing, checkMutedForOpen: false }))
    ) {
      throw new PierError('inbox_item_not_found', '未找到待拍板条目。', 404);
    }
    const updated = await this.store.updateInboxState(
      existing.id,
      existing.captainId,
      expectedVersion,
      {
        state: 'dismissed',
      },
    );
    if (!updated) {
      throw new PierError('version_conflict', '该待拍板条目版本冲突。', 409);
    }
    await this.events.emit({
      type: 'inbox.updated',
      ownerId,
      resourceId: updated.id,
      payload: {
        captainId: updated.captainId,
        itemId: updated.id,
        matterId: updated.matterId,
        state: updated.state,
      },
    });
    return updated;
  }
}
