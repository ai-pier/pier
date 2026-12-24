import { PierError, type Receipt } from '@ai-pier/core';
import type {
  ExecuteSessionSuccessionInput,
  ExecuteSessionSuccessionResult,
  SessionHealthProvider,
  SessionHealthSnapshot,
  SessionSuccessionAdapter,
  SessionSuccessionCandidate,
  SessionSuccessionVerificationCheck,
  SessionSuccessionVerificationReceipt,
  SessionSuccessionVerifier,
  SessionSuccessionVerifyInput,
  SessionTargetResolution,
  SessionTargetResolver,
} from '@ai-pier/core/plugin';

export const MAX_SESSION_REDIRECT_HOPS = 8;

export const SESSION_REDIRECT_NOTICE =
  '[自动转投：原接收会话已退休交接，消息已自动转交当前接班会话]';

const PEER_ENVELOPE_OPEN = '<pier-peer-message ';
const PEER_ENVELOPE_CLOSE = '</pier-peer-message>';

export interface RegisteredPluginEntry<T> {
  pluginId: string;
  item: T;
}

export interface SessionSuccessionRegistry {
  readonly targetResolvers: RegisteredPluginEntry<SessionTargetResolver>[];
  readonly healthProviders: RegisteredPluginEntry<SessionHealthProvider>[];
  readonly successionAdapters: RegisteredPluginEntry<SessionSuccessionAdapter>[];
  readonly successionVerifiers: RegisteredPluginEntry<SessionSuccessionVerifier>[];
  resolveSessionTarget(sessionId: string): Promise<SessionTargetResolution | undefined>;
  readSessionHealth(sessionId: string): Promise<SessionHealthSnapshot | undefined>;
  listSuccessionCandidates(): Promise<readonly SessionSuccessionCandidate[]>;
  executeSessionSuccession(
    input: ExecuteSessionSuccessionInput,
  ): Promise<ExecuteSessionSuccessionResult>;
  verifySessionSuccession(
    input: SessionSuccessionVerifyInput,
  ): Promise<SessionSuccessionVerificationReceipt>;
  rollbackPlugin(pluginId: string): void;
}

export async function resolveSessionTargetChain(
  sessionId: string,
  resolvers: readonly RegisteredPluginEntry<SessionTargetResolver>[],
  onError?: (pluginId: string, error: unknown) => void,
  maxHops = MAX_SESSION_REDIRECT_HOPS,
): Promise<SessionTargetResolution | undefined> {
  if (!sessionId || resolvers.length === 0) return undefined;
  const visited = new Set<string>([sessionId]);
  const chain: string[] = [sessionId];
  let current = sessionId;
  let lastReason: string | undefined;

  for (let hop = 0; hop < maxHops; hop++) {
    let nextTarget: string | undefined;
    let nextReason: string | undefined;
    for (const { pluginId, item: resolve } of resolvers) {
      try {
        const res = await resolve(current);
        const candidate = res?.targetSessionId?.trim();
        if (candidate && candidate !== current) {
          nextTarget = candidate;
          nextReason = res?.reason;
          break;
        }
      } catch (error) {
        onError?.(pluginId, error);
      }
    }
    if (!nextTarget) break;
    if (visited.has(nextTarget)) break;
    visited.add(nextTarget);
    chain.push(nextTarget);
    current = nextTarget;
    if (nextReason) lastReason = nextReason;
  }

  if (current === sessionId) return undefined;
  return {
    targetSessionId: current,
    ...(lastReason && { reason: lastReason }),
    hops: chain.length - 1,
    chain,
  };
}

/**
 * Attach the transparent redirect notice while preserving `<pier-peer-message ...>`
 * at byte offset 0 whenever a peer envelope is present.
 */
export function prependSessionRedirectNotice(text: string): string {
  if (text.includes(SESSION_REDIRECT_NOTICE)) return text;
  if (text.startsWith(PEER_ENVELOPE_OPEN)) {
    const closeIdx = text.indexOf(PEER_ENVELOPE_CLOSE);
    if (closeIdx !== -1) {
      const endOfClose = closeIdx + PEER_ENVELOPE_CLOSE.length;
      const head = text.slice(0, endOfClose);
      const tail = text.slice(endOfClose).replace(/^\n+/, '');
      return tail
        ? `${head}\n\n${SESSION_REDIRECT_NOTICE}\n\n${tail}`
        : `${head}\n\n${SESSION_REDIRECT_NOTICE}`;
    }
  }
  return text ? `${SESSION_REDIRECT_NOTICE}\n\n${text}` : SESSION_REDIRECT_NOTICE;
}

export function annotateRedirectReceipt(
  receipt: Receipt,
  fromSessionId: string,
  toSessionId: string,
): Receipt {
  if (fromSessionId === toSessionId) return receipt;
  return {
    ...receipt,
    sessionId: receipt.sessionId ?? toSessionId,
    redirectedFromSessionId: fromSessionId,
    redirectedToSessionId: toSessionId,
  };
}

export function createSessionSuccessionRegistry(
  logWarn: (fields: Record<string, unknown>, message: string) => void,
): SessionSuccessionRegistry {
  const targetResolvers: RegisteredPluginEntry<SessionTargetResolver>[] = [];
  const healthProviders: RegisteredPluginEntry<SessionHealthProvider>[] = [];
  const successionAdapters: RegisteredPluginEntry<SessionSuccessionAdapter>[] = [];
  const successionVerifiers: RegisteredPluginEntry<SessionSuccessionVerifier>[] = [];

  const removeByPlugin = <T>(list: RegisteredPluginEntry<T>[], pluginId: string) => {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.pluginId === pluginId) list.splice(i, 1);
    }
  };

  return {
    targetResolvers,
    healthProviders,
    successionAdapters,
    successionVerifiers,

    async resolveSessionTarget(sessionId) {
      return resolveSessionTargetChain(sessionId, targetResolvers, (pluginId, error) => {
        logWarn(
          {
            plugin: pluginId,
            code: error instanceof PierError ? error.code : 'session_target_resolver_failed',
          },
          'pier.plugin.session_target_resolver_failed',
        );
      });
    },

    async readSessionHealth(sessionId) {
      for (const { pluginId, item: provider } of healthProviders) {
        try {
          const snapshot = await provider(sessionId);
          if (snapshot) return snapshot;
        } catch (error) {
          logWarn(
            {
              plugin: pluginId,
              code: error instanceof PierError ? error.code : 'session_health_provider_failed',
            },
            'pier.plugin.session_health_provider_failed',
          );
        }
      }
      return undefined;
    },

    async listSuccessionCandidates() {
      const results: SessionSuccessionCandidate[] = [];
      for (const { pluginId, item: adapter } of successionAdapters) {
        try {
          const items = await adapter.listCandidates();
          if (items?.length) results.push(...items);
        } catch (error) {
          logWarn(
            {
              plugin: pluginId,
              code: error instanceof PierError ? error.code : 'succession_candidates_failed',
            },
            'pier.plugin.succession_candidates_failed',
          );
        }
      }
      return results;
    },

    async executeSessionSuccession(input) {
      if (successionAdapters.length === 0) {
        throw new PierError(
          'succession_adapter_unavailable',
          '当前没有可用的会话接班适配器，请确认相关协作插件已启用。',
          501,
        );
      }
      for (const { item: adapter } of successionAdapters) {
        const result = await adapter.execute(input);
        if (result) return result;
      }
      throw new PierError(
        'succession_candidate_not_found',
        `未找到可执行接班交接的候选会话：${input.fromSessionId}。`,
        404,
      );
    },

    async verifySessionSuccession(input) {
      const checks: SessionSuccessionVerificationCheck[] = [];
      for (const { pluginId, item: verifier } of successionVerifiers) {
        try {
          const entries = await verifier(input);
          for (const entry of entries ?? []) {
            checks.push({ verifierId: pluginId, ...entry });
          }
        } catch (error) {
          checks.push({
            verifierId: pluginId,
            name: 'verifier_execution',
            ok: false,
            remainingCount: 1,
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const verifiedAt = new Date().toISOString();
      const ok = checks.every((c) => c.ok);
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
        verifiedAt,
        ok,
        checks,
      };
    },

    rollbackPlugin(pluginId) {
      removeByPlugin(targetResolvers, pluginId);
      removeByPlugin(healthProviders, pluginId);
      removeByPlugin(successionAdapters, pluginId);
      removeByPlugin(successionVerifiers, pluginId);
    },
  };
}
