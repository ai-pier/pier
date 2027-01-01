import {
  PierError,
  extractMentionDigest,
  formatMentionEnvelope,
  resolveMentionSummaryNeed,
  sessionMentionLimits,
  type ResolvedSessionMention,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { parseRemote } from './device-hub.ts';
import type { SessionDirectory } from './session-directory.ts';

const SUMMARY_READ_TIMEOUT_MS = 4500;

async function readMentionDigestWithTimeout(
  service: PierService,
  sessionId: string,
): Promise<string> {
  const timer = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('mention_read_timeout')), SUMMARY_READ_TIMEOUT_MS),
  );
  try {
    const detail = await Promise.race([
      service.read(sessionId, { recentTurns: 1, toolBodies: 'on-demand' }),
      timer,
    ]);
    return extractMentionDigest(detail);
  } catch {
    return '（目标会话当前离线或暂不可读取）';
  }
}

export async function resolveAndFormatMentions(params: {
  text: string;
  mentions?: readonly SessionMention[];
  receiverSessionId?: string;
  receiverDeviceId?: string;
  receiverHasMcp: boolean;
  service: PierService;
  directory: SessionDirectory;
  catalog?: readonly Session[];
  authorizeMention?: (sessionId: string) => Promise<void>;
  resolveMentionTarget?: (targetId: string) => Promise<{ resolvedSessionId: string }>;
}): Promise<{ text: string; resolved: ResolvedSessionMention[] }> {
  const {
    text,
    mentions,
    receiverSessionId,
    receiverDeviceId,
    receiverHasMcp,
    service,
    directory,
    authorizeMention,
    resolveMentionTarget,
  } = params;

  if (!mentions?.length) {
    return { text, resolved: [] };
  }

  // Deduplicate and cap mentions cleanly, resolving logical targets to their active member.
  const unique: SessionMention[] = [];
  const seen = new Set<string>();
  for (const item of mentions) {
    const rawId = item.sessionId?.trim();
    if (!rawId) continue;
    const id = resolveMentionTarget ? (await resolveMentionTarget(rawId)).resolvedSessionId : rawId;
    if (!id || id === receiverSessionId || seen.has(id)) continue;
    seen.add(id);
    unique.push({ ...item, sessionId: id });
    if (unique.length >= sessionMentionLimits.count) break;
  }

  if (!unique.length) {
    return { text, resolved: [] };
  }

  // Authorize every mentioned session before reading metadata or digests.
  if (authorizeMention) {
    for (const item of unique) {
      await authorizeMention(item.sessionId);
    }
  }

  let byId = new Map<string, Session>();
  try {
    const sessions = params.catalog ?? (await directory.read()).sessions;
    byId = new Map(sessions.map((s) => [s.id, s]));
  } catch {
    /* Fall back gracefully to caller-provided metadata if catalog read fails. */
  }

  const resolved = await Promise.all(
    unique.map(async (item): Promise<ResolvedSessionMention> => {
      const live = byId.get(item.sessionId);
      const targetDeviceId = parseRemote(item.sessionId)?.device ?? live?.device?.id;
      const needSummary = resolveMentionSummaryNeed(item.mode, {
        receiverDeviceId,
        receiverHasMcp,
        targetDeviceId,
      });

      let summary: string | undefined;
      if (needSummary) {
        if (live?.device && !live.device.online) {
          summary = '（目标设备当前离线，暂无法拉取最新摘要）';
        } else {
          summary = await readMentionDigestWithTimeout(service, item.sessionId);
        }
      }

      return {
        sessionId: item.sessionId,
        title: live?.title || item.title || item.sessionId,
        agent: live?.agent ?? item.agent,
        deviceName:
          live?.device?.name ?? item.deviceName ?? (targetDeviceId ? undefined : '中心设备'),
        cwd: live?.cwd ?? item.cwd,
        hasSummary: needSummary,
        ...(summary && { summary }),
      };
    }),
  );

  return {
    text: formatMentionEnvelope(text, resolved, { receiverHasMcp }),
    resolved,
  };
}

export function assertMentionsAllowed(
  hasShareGrant: boolean,
  mentions?: readonly SessionMention[],
) {
  if (hasShareGrant && mentions?.length) {
    throw new PierError('share_scope_denied', '单会话分享访客不可引用其他会话。', 403);
  }
}
