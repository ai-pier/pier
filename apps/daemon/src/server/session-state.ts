import {
  PierError,
  isPermissionModeWithinCeiling,
  type Detail,
  type Receipt,
  type ReplySettings,
  type TurnDelivery,
  type Session,
} from '@ai-pier/core';
import { parseRemote } from '../device-hub.ts';
import { FederatedService } from '../federated-service.ts';
import { annotateSession } from '../session-annotations.ts';
import { sessionStream } from '../stream-callback.ts';
import type { ServerRuntime } from '../server.ts';
export function createSessionState({ service, hub, journal, events, directory }: ServerRuntime) {
  async function applyRememberedPermissionMode(
    sessionId: string,
    replySelection?: ReplySettings,
  ): Promise<ReplySettings | undefined> {
    const lock = await journal.sessionPermissionLock(sessionId);
    if (lock) {
      if (replySelection?.permissionMode) {
        return isPermissionModeWithinCeiling(replySelection.permissionMode, lock.maxPermissionMode)
          ? replySelection
          : { ...replySelection, permissionMode: lock.maxPermissionMode };
      }
      const remembered = await journal.sessionPermissionMode(sessionId);
      const effective =
        remembered && isPermissionModeWithinCeiling(remembered, lock.maxPermissionMode)
          ? remembered
          : lock.maxPermissionMode;
      return { ...replySelection, permissionMode: effective };
    }
    if (replySelection?.permissionMode) return replySelection;
    const remembered = await journal.sessionPermissionMode(sessionId);
    if (!remembered) return replySelection;
    return { ...replySelection, permissionMode: remembered };
  }

  async function enforceMessagePermissionCeiling(
    sessionId: string,
    settings: ReplySettings | undefined,
    delivery?: TurnDelivery,
  ): Promise<ReplySettings | undefined> {
    const lock = await journal.sessionPermissionLock(sessionId);
    if (!lock) {
      return delivery ? settings : applyRememberedPermissionMode(sessionId, settings);
    }
    if (settings?.permissionMode) {
      if (!isPermissionModeWithinCeiling(settings.permissionMode, lock.maxPermissionMode)) {
        throw new PierError(
          'permission_locked',
          '该会话已锁定权限上限，禁止超出锁定权限模式。',
          403,
        );
      }
      return settings;
    }
    if (delivery) return settings;
    const remembered = await journal.sessionPermissionMode(sessionId);
    const enforcedMode =
      remembered && isPermissionModeWithinCeiling(remembered, lock.maxPermissionMode)
        ? remembered
        : lock.maxPermissionMode;
    return { ...settings, permissionMode: enforcedMode };
  }

  async function annotateSingleSession(
    sessionId: string,
    session: Session,
    archiveScope?: string,
  ): Promise<Session> {
    const [meta, lock, customTitle, archived] = await Promise.all([
      journal.sessionIsolation(sessionId),
      journal.sessionPermissionLock(sessionId),
      journal.sessionTitle(sessionId),
      archiveScope !== undefined && journal.isSessionArchived(sessionId, archiveScope),
    ]);
    return annotateSession(session, meta, lock, customTitle, archived);
  }

  async function withRememberedPermission(
    sessionId: string,
    detail: Detail,
    archiveScope?: string,
  ): Promise<Detail> {
    const [replySelection, session] = await Promise.all([
      applyRememberedPermissionMode(sessionId, detail.replySelection),
      annotateSingleSession(sessionId, detail.session, archiveScope),
    ]);
    if (replySelection === detail.replySelection && session === detail.session) return detail;
    return { ...detail, replySelection, session };
  }

  async function readRecordedOperation(requestId: string) {
    if (service instanceof FederatedService) {
      const remote = await service.remoteOperation(requestId);
      if (remote) {
        // Remote operations have no Hub-local sends row; bind durable security meta
        // to the real created/forked session once the node confirms completion.
        if (remote.state === 'completed' && remote.receipt?.sessionId)
          await journal.applyPendingOperationSecurity(requestId, remote.receipt.sessionId);
        return remote;
      }
    }
    return journal.operation(requestId, (id, cwd) =>
      service instanceof FederatedService
        ? service.authorizeRecordAsync(id, cwd)
        : service.authorizeRecord(id, cwd),
    );
  }

  async function sendSystemCallbackMessage(
    sessionId: string,
    text: string,
    requestId: string,
  ): Promise<Receipt> {
    const effectiveSettings = await applyRememberedPermissionMode(sessionId, undefined);
    if (service instanceof FederatedService && parseRemote(sessionId)) {
      return (await service.dispatchRemote(sessionId, 'message', requestId, {
        text,
        ...(effectiveSettings && { settings: effectiveSettings }),
      })) as Receipt;
    }
    if (await hub?.store.operationRoute(requestId)) {
      throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
    }
    const { cwd, agent, deliver } = await service.prepareSend(
      sessionId,
      text,
      undefined,
      effectiveSettings,
      requestId,
    );
    return journal.dispatch(
      sessionId,
      text,
      requestId,
      () => deliver(sessionStream(events, { id: sessionId, cwd, agent }, requestId)),
      { cwd, kind: 'message', ...(effectiveSettings && { settings: effectiveSettings }) },
    );
  }

  async function verifyShareableSession(id: string) {
    const remote = parseRemote(id);
    if (remote && service instanceof FederatedService) {
      const known =
        (await service.hub.store.get(remote.device))?.sessions.some(
          (s) => s.id === remote.session,
        ) === true;
      if (known) return;
      const list = await directory.read();
      if (list.sessions.some((s) => s.id === id)) return;
      throw new PierError('session_not_found', '会话不存在。', 404);
    }
    await service.authorize(id);
  }
  async function resolveSessionForRename(id: string): Promise<{
    getOriginalTitle(): Promise<string>;
  }> {
    const remote = parseRemote(id);
    if (remote && service instanceof FederatedService) {
      const found = (await service.hub.store.get(remote.device))?.sessions.find(
        (s) => s.id === remote.session,
      );
      if (!found) throw new PierError('session_not_found', '会话不存在。', 404);
      return { getOriginalTitle: async () => found.title };
    }
    const authorized = await service.authorize(id);
    return {
      getOriginalTitle: async () => {
        if ('title' in authorized.session && typeof authorized.session.title === 'string') {
          return authorized.session.title;
        }
        return (await authorized.adapter.lookup(authorized.nativeId)).title;
      },
    };
  }

  return {
    applyRememberedPermissionMode,
    enforceMessagePermissionCeiling,
    annotateSingleSession,
    withRememberedPermission,
    readRecordedOperation,
    sendSystemCallbackMessage,
    verifyShareableSession,
    resolveSessionForRename,
  };
}
