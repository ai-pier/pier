import { PierError } from '@ai-pier/core';
import type { PluginWorkspaceInfo } from '@ai-pier/core/plugin';
import type { PluginServerHost } from '../plugin-server.ts';
import type { HookContext } from '../server.ts';
import { canonicalEventRows } from '../event-session-ownership.ts';

function compileEventTypeMatcher(types: readonly string[]): (type: string) => boolean {
  if (!Array.isArray(types)) {
    throw new PierError('invalid_request', 'watchEvents.types 必须是字符串数组。', 400);
  }
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const raw of types) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const item = raw.trim();
    if (item === '*') return () => true;
    if (item.endsWith('*')) prefixes.push(item.slice(0, -1));
    else exact.add(item);
  }
  return (type: string) => exact.has(type) || prefixes.some((prefix) => type.startsWith(prefix));
}

export function createPluginSubscriptions({
  hub,
  registry,
  localDeviceId,
  app,
  events,
  eventBus,
  service,
}: HookContext) {
  const watchEventUnsubscribes = new Set<() => void>();
  const workspaceChangeListeners = new Set<(ws: PluginWorkspaceInfo) => void>();
  let joinedHubId: string | undefined;
  function workspace(): PluginWorkspaceInfo {
    const sessionGroupingPluginId = registry.sessionGroupingPluginId();
    return {
      id: localDeviceId,
      role: joinedHubId ? 'node' : 'hub',
      ...(joinedHubId && { hubId: joinedHubId }),
      ...(sessionGroupingPluginId && { sessionGroupingPluginId }),
    };
  }
  let lastWorkspaceSnapshot = JSON.stringify(workspace());
  function publishWorkspaceInfo(notify = true) {
    const next = workspace();
    const serialized = JSON.stringify(next);
    if (serialized === lastWorkspaceSnapshot) return;
    lastWorkspaceSnapshot = serialized;
    if (!notify) return;
    for (const listener of [...workspaceChangeListeners]) {
      try {
        listener(next);
      } catch (err) {
        app.log.warn(
          { code: err instanceof PierError ? err.code : 'plugin_workspace_listener_failed' },
          'pier.plugin.workspace_change_failed',
        );
      }
    }
  }
  async function syncWorkspaceInfo(notify: boolean): Promise<void> {
    if (!hub) return;
    joinedHubId = (await hub.store.joined())?.id;
    publishWorkspaceInfo(notify);
  }
  const unsubscribeStoreJoin = hub?.store.onJoinChange?.((joined) => {
    joinedHubId = joined?.id;
    publishWorkspaceInfo();
  });

  const methods: Pick<PluginServerHost, 'workspace' | 'onWorkspaceChange' | 'watchEvents'> = {
    workspace,
    onWorkspaceChange(listener) {
      workspaceChangeListeners.add(listener);
      return () => {
        workspaceChangeListeners.delete(listener);
      };
    },
    watchEvents(options, consume) {
      const matchesType = compileEventTypeMatcher(options.types);
      const epoch = events.epoch;
      let closed = false;
      let pumping = false;
      let dirty = false;
      let initialized = options.after?.epoch === epoch;
      let cursor = options.after?.cursor ?? 0;
      let firstSeenLiveCursor: number | undefined;
      let needsResetNotice = Boolean(options.after && !initialized);
      let initialBounds = initialized ? undefined : events.bounds();
      const pump = async () => {
        if (closed || pumping) {
          dirty = true;
          return;
        }
        pumping = true;
        try {
          do {
            dirty = false;
            if (!initialized) {
              const bounds = await (initialBounds ?? events.bounds());
              if (closed) return;
              cursor =
                firstSeenLiveCursor !== undefined
                  ? Math.min(bounds.last, firstSeenLiveCursor - 1)
                  : bounds.last;
              initialized = true;
              // A subscription without a cursor starts at the tail. Include events observed while
              // the initial bounds query was outstanding, even when they fall inside that snapshot.
              if (!needsResetNotice && firstSeenLiveCursor === undefined && !dirty) break;
            }
            if (needsResetNotice) {
              needsResetNotice = false;
              await consume({ epoch, cursor, reset: true, events: [] });
              if (closed) return;
            }
            while (!closed) {
              const page = await events.replay(cursor);
              if (closed) return;
              if (page.reset !== undefined) {
                const nextCursor = page.reset;
                await consume({ epoch, cursor: nextCursor, reset: true, events: [] });
                cursor = nextCursor;
                if (closed) return;
                continue;
              }
              if (!page.rows.length) break;
              const nextCursor = page.rows.at(-1)!.event.cursor;
              const matched = (await canonicalEventRows(service, page.rows))
                .map((row) => row.event)
                .filter((event) => matchesType(event.type));
              if (matched.length) {
                const maxChunk = 64;
                for (let offset = 0; offset < matched.length; offset += maxChunk) {
                  if (closed) return;
                  const chunk = matched.slice(offset, offset + maxChunk);
                  const isLastChunk = offset + maxChunk >= matched.length;
                  const chunkCursor = isLastChunk ? nextCursor : chunk.at(-1)!.cursor;
                  await consume({ epoch, cursor: chunkCursor, reset: false, events: chunk });
                  if (closed) return;
                  if (!isLastChunk) {
                    await new Promise<void>((resolve) => setImmediate(resolve));
                  }
                }
              }
              cursor = nextCursor;
              if (page.rows.length < 128) break;
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          } while (!closed && dirty);
        } catch (err) {
          initialBounds = undefined;
          app.log.warn(
            { code: err instanceof PierError ? err.code : 'plugin_watch_events_failed' },
            'pier.plugin.watch_events_failed',
          );
        } finally {
          pumping = false;
          if (!closed && dirty) queueMicrotask(() => void pump());
        }
      };
      const wakeFromCursor = (eventCursor?: number) => {
        if (closed) return;
        if (eventCursor !== undefined) {
          if (!initialized && firstSeenLiveCursor === undefined) {
            firstSeenLiveCursor = eventCursor;
          }
          if (initialized && eventCursor <= cursor) return;
        }
        dirty = true;
        if (!pumping) queueMicrotask(() => void pump());
      };
      const unsubscribeStore = events.subscribe(({ event }) => wakeFromCursor(event.cursor));
      const unsubscribeBus = eventBus.subscribe((message) => {
        if (message.type === 'event.appended') {
          wakeFromCursor(message.cursor);
        }
      });
      const stop = () => {
        if (closed) return;
        closed = true;
        unsubscribeStore();
        unsubscribeBus();
        watchEventUnsubscribes.delete(stop);
      };
      watchEventUnsubscribes.add(stop);
      queueMicrotask(() => void pump());
      return stop;
    },
  };
  function closePluginSubscriptions() {
    for (const stop of [...watchEventUnsubscribes]) stop();
    unsubscribeStoreJoin?.();
    workspaceChangeListeners.clear();
  }
  return { methods, syncWorkspaceInfo, publishWorkspaceInfo, closePluginSubscriptions };
}
