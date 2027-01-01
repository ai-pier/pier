import {
  PierError,
  type Detail,
  type PierMcpAccess,
  type ReplyImage,
  type ReplySettings,
} from '@ai-pier/core';
import type { FastifyBaseLogger } from 'fastify';
import { createNativeSession } from '../create-session.ts';
import { FederatedService } from '../federated-service.ts';
import type { ServerContext } from '../server.ts';
import type { SetSessionIsolationInput } from '../storage/types.ts';
import {
  collectSwitchGitBreakpoint,
  formatSwitchGitBreakpoint,
  type SwitchGitBreakpoint,
} from './fork-switch-git.ts';

const switchHandoffExcerptLimit = 1200;

/**
 * Generic handoff prompt for a cross-runtime switch. It carries only source
 * identity, title, a bounded latest-progress excerpt and optional read-only
 * Git workspace breakpoint so the successor runtime can continue without
 * replaying the whole transcript. No plugin concepts.
 */
export function buildSwitchHandoffText(
  source: Detail,
  userText: string | undefined,
  alignedFromCwd?: string,
  gitBreakpoint?: SwitchGitBreakpoint,
): string {
  const title = source.session.title?.trim();
  const latestAssistant = [...source.messages]
    .reverse()
    .find((message) => message.role === 'assistant' && message.text.trim());
  const excerpt = latestAssistant?.text
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, switchHandoffExcerptLimit);
  const gitSection = formatSwitchGitBreakpoint(gitBreakpoint);
  const header = [
    `【跨 Runtime 接续】请接续源会话 ${source.session.id}${title ? `《${title}》` : ''} 的工作，沿用既有目标、约束与约定，不要重复已完成的步骤。`,
    alignedFromCwd
      ? `源会话原工作目录：${alignedFromCwd}（目标运行时已自动对齐至绑定项目目录）。`
      : undefined,
    excerpt ? `源会话最近进展：${excerpt}` : undefined,
    gitSection,
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n');
  const instruction = userText?.trim();
  return instruction ? `${header}\n\n${instruction}` : header;
}

export async function executeCrossRuntimeFork(input: {
  ctx: Pick<
    ServerContext,
    'service' | 'hub' | 'journal' | 'events' | 'observer' | 'notifySessionCreated' | 'providerStore'
  >;
  log: FastifyBaseLogger;
  sourceId: string;
  sourceDetail: Detail;
  targetAgent: string;
  effectiveCwd: string;
  alignedToBoundCwd: boolean;
  text: string | undefined;
  images: ReplyImage[] | undefined;
  effectiveSettings: ReplySettings | undefined;
  explicitEffort?: boolean;
  inheritedPierMcp: PierMcpAccess | undefined;
  permissionMode: string | undefined;
  effectiveMaxPermissionMode: string | undefined;
  isolation: SetSessionIsolationInput | undefined;
  requestId: string;
  isRemoteSource: boolean;
  remoteDeviceId: string | undefined;
}) {
  const {
    ctx: { service, hub, journal, events, observer, notifySessionCreated, providerStore },
    log,
    sourceId,
    sourceDetail,
    targetAgent,
    effectiveCwd,
    alignedToBoundCwd,
    text,
    images,
    effectiveSettings,
    explicitEffort,
    inheritedPierMcp,
    permissionMode,
    effectiveMaxPermissionMode,
    isolation,
    requestId,
    isRemoteSource,
    remoteDeviceId,
  } = input;

  const gitBreakpoint = !isRemoteSource
    ? await collectSwitchGitBreakpoint(effectiveCwd, {
        onSkip: (reason) => {
          log.debug(
            { sourceSession: sourceId, operationId: requestId, reason },
            'pier.fork.switch_runtime.git_breakpoint_skipped',
          );
        },
      })
    : undefined;
  const switchText = buildSwitchHandoffText(
    sourceDetail,
    text,
    alignedToBoundCwd ? sourceDetail.session.cwd : undefined,
    gitBreakpoint,
  );
  const lineageMeta = {
    agent: targetAgent,
    cwd: effectiveCwd,
    requestId,
    ...(inheritedPierMcp && { pierMcp: inheritedPierMcp }),
    sourceSessionId: sourceId,
    lineageKind: 'switch-runtime' as const,
  };

  if (isRemoteSource && service instanceof FederatedService && remoteDeviceId) {
    // Persist lineage + security before the RPC so a delivery_unknown
    // reconciliation still drives idempotent inheritance on the center.
    await journal.savePendingOperationSecurity(requestId, {
      ...(permissionMode && { permissionMode, persistPermission: true }),
      maxPermissionMode: effectiveMaxPermissionMode,
      isolation,
      sessionCreated: lineageMeta,
    });
    const remoteReceipt = await service.createRemoteSession(remoteDeviceId, {
      agent: targetAgent,
      cwd: effectiveCwd,
      text: switchText,
      requestId,
      ...(inheritedPierMcp && { pierMcp: inheritedPierMcp }),
      ...(images?.length && { images }),
      ...(effectiveSettings && { settings: effectiveSettings }),
      ...(explicitEffort !== undefined && { explicitEffort }),
      ...(effectiveMaxPermissionMode && { maxPermissionMode: effectiveMaxPermissionMode }),
      ...(isolation && { isolation }),
      sourceSessionId: sourceId,
      lineageKind: 'switch-runtime',
    });
    if (remoteReceipt.sessionId) {
      if (effectiveMaxPermissionMode)
        await journal.lockSessionPermissionMode(
          remoteReceipt.sessionId,
          effectiveMaxPermissionMode,
        );
      if (permissionMode)
        await journal.rememberSessionPermissionMode(remoteReceipt.sessionId, permissionMode);
      if (isolation) await journal.setSessionIsolation(remoteReceipt.sessionId, isolation);
      await notifySessionCreated({
        sessionId: remoteReceipt.sessionId,
        deviceId: remoteDeviceId,
        ...lineageMeta,
      });
    }
    return remoteReceipt;
  }

  if (await hub?.store.operationRoute(requestId))
    throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
  const switchReceipt = await createNativeSession(
    service,
    journal,
    events,
    {
      agent: targetAgent,
      cwd: effectiveCwd,
      text: switchText,
      requestId,
      ...(images?.length && { images }),
      settings: effectiveSettings,
      ...(inheritedPierMcp && { pierMcp: inheritedPierMcp }),
      maxPermissionMode: effectiveMaxPermissionMode,
      isolation,
      sourceSessionId: sourceId,
      lineageKind: 'switch-runtime',
    },
    undefined,
    providerStore,
  );
  if (switchReceipt.sessionId)
    await notifySessionCreated({ sessionId: switchReceipt.sessionId, ...lineageMeta });
  observer.wake();
  log.info(
    {
      sourceSession: sourceId,
      switchedSession: switchReceipt.sessionId,
      targetAgent,
      operationId: requestId,
    },
    'pier.fork.switch_runtime.acknowledged',
  );
  return switchReceipt;
}
