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
export const DEFAULT_DIGEST_READ_CONCURRENCY = 6;

export interface SessionReplyReadOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SessionReplyReadManyOptions extends SessionReplyReadOptions {
  concurrency?: number;
  recentTurns?: number;
  shouldAbort?: () => boolean;
}

export class SessionReplies {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly stopped: () => boolean;
  private inFlightReads = 0;
  private readonly slotWaiters: Array<() => void> = [];

  constructor(store: MattersStoreLike, host: PierPluginServerHost, stopped: () => boolean) {
    this.store = store;
    this.host = host;
    this.stopped = stopped;
  }

  private releaseReadSlot(): void {
    this.inFlightReads = Math.max(0, this.inFlightReads - 1);
    const next = this.slotWaiters.shift();
    if (next) next();
  }

  private async acquireReadSlot(
    maxInFlight: number,
    timeoutMs: number,
    signal?: AbortSignal,
    shouldAbort?: () => boolean,
  ): Promise<boolean> {
    const deadlineMs = Date.now() + timeoutMs;
    while (this.inFlightReads >= maxInFlight) {
      if (this.stopped() || signal?.aborted || shouldAbort?.()) return false;
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) return false;
      const acquired = await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          const idx = this.slotWaiters.indexOf(onRelease);
          if (idx >= 0) this.slotWaiters.splice(idx, 1);
          resolve(ok);
        };
        const onRelease = () => finish(true);
        const onAbort = () => finish(false);
        this.slotWaiters.push(onRelease);
        signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => finish(false), remainingMs);
      });
      if (!acquired) return false;
    }
    if (this.stopped() || signal?.aborted || shouldAbort?.()) return false;
    this.inFlightReads += 1;
    return true;
  }

  private async readAcquired(
    sessionId: string,
    recentTurns: number,
    options?: SessionReplyReadOptions,
  ): Promise<Detail | undefined> {
    const timeoutMs = options?.timeoutMs ?? DIGEST_READ_TIMEOUT_MS;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const abortOrTimeout = new Promise<never>((_, reject) => {
      const rejectAbort = () => {
        if (!timedOut) {
          reject(new PierError('digest_aborted', '摘要读取已取消。', 499));
        }
      };
      if (controller.signal.aborted) {
        rejectAbort();
        return;
      }
      controller.signal.addEventListener('abort', rejectAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        // Reject with `digest_timeout` BEFORE aborting so timeout diagnostics are never masked.
        reject(new PierError('digest_timeout', '摘要读取超时。', 504));
        controller.abort();
      }, timeoutMs);
    });
    // Prevent unhandled rejection if readSession settles first while timeout fires later.
    abortOrTimeout.catch(() => undefined);

    const readPromise = Promise.resolve().then(() => this.host.readSession(sessionId, recentTurns));
    // Track actual unsettled underlying reads so timed-out promises cannot cause unbounded fan-out.
    readPromise.then(
      () => this.releaseReadSlot(),
      () => this.releaseReadSlot(),
    );

    try {
      return await Promise.race([readPromise, abortOrTimeout]);
    } catch (error) {
      if (error instanceof PierError && error.code === 'digest_aborted') {
        return undefined;
      }
      this.host.log('warn', 'pier.matters.digest_unavailable', {
        sessionId,
        code: error instanceof PierError ? error.code : 'read_failed',
      });
      return undefined;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async read(
    sessionId: string,
    recentTurns = 1,
    options?: SessionReplyReadOptions,
  ): Promise<Detail | undefined> {
    if (this.stopped() || options?.signal?.aborted) return undefined;
    const timeoutMs = options?.timeoutMs ?? DIGEST_READ_TIMEOUT_MS;
    const acquired = await this.acquireReadSlot(
      DEFAULT_DIGEST_READ_CONCURRENCY,
      timeoutMs,
      options?.signal,
    );
    if (!acquired) {
      if (!this.stopped() && !options?.signal?.aborted) {
        this.host.log('warn', 'pier.matters.digest_unavailable', {
          sessionId,
          code: 'digest_timeout',
        });
      }
      return undefined;
    }
    return this.readAcquired(sessionId, recentTurns, options);
  }

  async readMany(
    sessionIds: readonly string[],
    options?: SessionReplyReadManyOptions,
  ): Promise<(Detail | undefined)[]> {
    const results: (Detail | undefined)[] = new Array(sessionIds.length).fill(undefined);
    if (sessionIds.length === 0) return results;
    const concurrency = Math.max(
      1,
      Math.min(
        DEFAULT_DIGEST_READ_CONCURRENCY,
        options?.concurrency ?? DEFAULT_DIGEST_READ_CONCURRENCY,
      ),
    );
    const timeoutMs = options?.timeoutMs ?? DIGEST_READ_TIMEOUT_MS;
    const recentTurns = options?.recentTurns ?? 1;
    let nextIndex = 0;
    let saturatedTimedOut = false;

    const worker = async () => {
      while (nextIndex < sessionIds.length) {
        if (this.stopped() || options?.signal?.aborted || options?.shouldAbort?.()) return;
        const current = nextIndex;
        nextIndex += 1;
        const sessionId = sessionIds[current]!;
        if (saturatedTimedOut && this.inFlightReads >= concurrency) {
          this.host.log('warn', 'pier.matters.digest_unavailable', {
            sessionId,
            code: 'digest_timeout',
          });
          continue;
        }
        const acquired = await this.acquireReadSlot(
          concurrency,
          timeoutMs,
          options?.signal,
          options?.shouldAbort,
        );
        if (!acquired) {
          if (!this.stopped() && !options?.signal?.aborted && !options?.shouldAbort?.()) {
            saturatedTimedOut = true;
            this.host.log('warn', 'pier.matters.digest_unavailable', {
              sessionId,
              code: 'digest_timeout',
            });
          }
          continue;
        }
        saturatedTimedOut = false;
        results[current] = await this.readAcquired(sessionId, recentTurns, {
          timeoutMs,
          signal: options?.signal,
        });
      }
    };

    const workerCount = Math.min(concurrency, sessionIds.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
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
