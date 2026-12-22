import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MattersStoreLike } from './store-types.ts';
import { PierError, parseMentionEnvelope, type Detail } from '@ai-pier/core';
import { selectExchanges } from '@ai-pier/core/timeline';
import { matterLimits } from './model.ts';

function stripMarkdownToReplyPreview(raw: string, maxChars: number): string {
  const withoutEnvelopes = parseMentionEnvelope(raw).text;
  const cleaned = withoutEnvelopes
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+|\d+\.[ \t]+)/gm, '')
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*$/gm, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(?<!\w)__([^_]+)__(?!\w)/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/[|]+/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function extractCoordinatorReply(detail: Detail): { replyAt: string; preview: string } | undefined {
  const exchanges = selectExchanges(detail.messages, { turns: detail.turns });
  const latest = exchanges.at(-1);
  if (!latest) return undefined;
  const userFacing = latest.answer.filter(
    (m) => m.role === 'assistant' && !m.presentation && !!m.text.trim(),
  );
  if (!userFacing.length) return undefined;
  const lastMsg = userFacing.at(-1)!;
  const joined = userFacing
    .map((m) => stripMarkdownToReplyPreview(m.text, matterLimits.replyPreviewChars * 2))
    .filter(Boolean)
    .join(' ')
    .trim();
  if (!joined) return undefined;
  const preview =
    joined.length <= matterLimits.replyPreviewChars
      ? joined
      : `${joined.slice(0, Math.max(1, matterLimits.replyPreviewChars - 1)).trimEnd()}…`;
  const replyAt =
    lastMsg.completedAt || lastMsg.at || detail.session.updatedAt || new Date().toISOString();
  return { replyAt, preview };
}

const DIGEST_READ_TIMEOUT_MS = 4500;

export class SessionReplies {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly stopped: () => boolean;

  constructor(store: MattersStoreLike, host: PierPluginServerHost, stopped: () => boolean) {
    this.store = store;
    this.host = host;
    this.stopped = stopped;
  }

  async read(sessionId: string, recentTurns = 1): Promise<Detail | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new PierError('digest_timeout', '摘要读取超时。', 504)),
        DIGEST_READ_TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([this.host.readSession(sessionId, recentTurns), timeout]);
    } catch (error) {
      this.host.log('warn', 'pier.matters.digest_unavailable', {
        sessionId,
        code: error instanceof PierError ? error.code : 'read_failed',
      });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async recordCoordinatorReply(sessionId: string): Promise<boolean> {
    if (this.stopped()) return false;
    const binding = await this.store.getBinding(sessionId);
    if (!binding || binding.role !== 'coordinator') return false;
    const detail = await this.read(sessionId);
    if (this.stopped() || !detail) return false;
    const latestBinding = await this.store.getBinding(sessionId);
    if (!latestBinding || latestBinding.role !== 'coordinator') return false;
    const reply = extractCoordinatorReply(detail);
    if (!reply) return false;
    const updated = await this.store.recordSessionReply(sessionId, reply.replyAt, reply.preview);
    if (updated) {
      this.host.notifyWorkspaceChange();
    }
    return updated;
  }
}
