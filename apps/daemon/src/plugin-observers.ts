import type { FastifyBaseLogger } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { AgentToolCallEvent } from '@ai-pier/core/plugin';

type Listener<T> = (event: T) => void;
type Unsubscribe = () => void;

export function pluginSubscriptions(pluginId: string, log: FastifyBaseLogger) {
  const subscriptions = new Set<Unsubscribe>();
  let closed = false;

  function track(unsubscribe: Unsubscribe) {
    const remove = () => {
      if (!subscriptions.delete(remove)) return;
      try {
        unsubscribe();
      } catch {
        log.warn({ pluginId }, 'pier.plugin.unsubscribe_failed');
      }
    };
    subscriptions.add(remove);
    if (closed) remove();
    return remove;
  }

  function isolate<T>(hook: 'onPluginEvent' | 'onAgentToolCall', listener: Listener<T>) {
    const warn = () => log.warn({ pluginId, hook }, 'pier.plugin.observer_failed');
    return (event: T) => {
      try {
        // Plugin payloads can be nested. No listener may mutate the store's notification.
        const result = listener(hook === 'onPluginEvent' ? structuredClone(event) : event);
        // A void callback may still be implemented by an async function.
        if (result !== undefined) void Promise.resolve(result).catch(warn);
      } catch {
        warn();
      }
    };
  }

  return {
    track,
    isolate,
    close() {
      closed = true;
      for (const remove of subscriptions) remove();
    },
  };
}

type ToolIdentity = Pick<AgentToolCallEvent, 'toolName' | 'pluginId' | 'access' | 'sessionId'>;

export function agentToolCalls() {
  const listeners = new Set<Listener<AgentToolCallEvent>>();
  return {
    subscribe(listener: Listener<AgentToolCallEvent>) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async run(identity: ToolIdentity | undefined, execute: () => Promise<object>) {
      if (!identity || !listeners.size) return execute();
      const start = Date.now();
      let errorCode: string | undefined;
      try {
        return await execute();
      } catch (error) {
        errorCode =
          error instanceof PierError &&
          typeof error.code === 'string' &&
          /^[a-z][a-z0-9_]{0,63}$/.test(error.code)
            ? error.code
            : 'internal_error';
        throw error;
      } finally {
        const end = Date.now();
        const { toolName, access, pluginId, sessionId } = identity;
        const event: AgentToolCallEvent = Object.freeze({
          toolName,
          access,
          ...(pluginId && { pluginId }),
          ...(sessionId && { sessionId }),
          durationMs: Math.max(0, end - start),
          ok: errorCode === undefined,
          ...(errorCode && { errorCode }),
          at: new Date(end).toISOString(),
        });
        for (const listener of [...listeners]) listener(event);
      }
    },
  };
}
