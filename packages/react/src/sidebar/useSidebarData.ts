import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  maintenanceExpiry,
  attentionEventStamp,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import type { PierWebState } from '@ai-pier/core/plugin';
import { createSharedEventStream, type PierWebPluginRuntime } from '@ai-pier/sdk';
import { formatError } from '../primitives/shared.ts';
import { useWorkspaceAccess } from '../primitives/useWorkspaceAccess.ts';
import type { PierSessionSidebarProps } from './types.ts';

const empty: PierWebState = { sessions: [], devices: [], runtimes: [] };

// One request owner per resource. Replacing the client or switching to
// controlled mode cancels the old read, including its completion handler.
function useResource<T>(read: ((signal: AbortSignal) => Promise<T>) | undefined) {
  const [result, setResult] = useState<{
    read: typeof read;
    data?: T;
    pending: boolean;
    error?: string;
  }>();
  const owner = useMemo(() => {
    let controller: AbortController | undefined;
    let queued: typeof read;
    let busy = false;
    // Catalog invalidations can arrive faster than a round trip. Finish the
    // in-flight read and retain one follow-up, including an explicit refresh.
    async function load(request = read) {
      if (!controller || !request) return;
      if (busy) {
        if (!queued || request !== read) queued = request;
        return;
      }
      busy = true;
      const { signal } = controller;
      queued = request;
      while (queued && !signal.aborted) {
        const next: NonNullable<typeof read> = queued;
        queued = undefined;
        setResult((prev) => ({
          read,
          data: prev?.read === read ? prev?.data : undefined,
          pending: true,
        }));
        try {
          const data = await next(signal);
          if (!signal.aborted) setResult({ read, data, pending: false });
        } catch (cause) {
          if (!signal.aborted)
            setResult((prev) => ({
              read,
              data: prev?.data,
              pending: false,
              error: formatError(cause, 'Request failed'),
            }));
        }
      }
      if (!signal.aborted) busy = false;
    }
    return {
      load,
      start() {
        controller = new AbortController();
        void load();
        return () => {
          controller?.abort();
          controller = undefined;
          queued = undefined;
          busy = false;
        };
      },
    };
  }, [read]);
  useEffect(owner.start, [owner]);
  return { load: owner.load, ...(result?.read === read ? result : undefined) };
}

export function useSidebarData(props: PierSessionSidebarProps, host?: PierWebPluginRuntime) {
  const { client, selectedSessionId, onSelectSession, onNewSession } = props;
  const controlled = props.sessions !== undefined;
  const catalog = useResource<SessionList>(
    useMemo(
      () => (controlled ? undefined : (signal: AbortSignal) => client.list({ signal })),
      [client, controlled],
    ),
  );
  const inventory = useResource(
    useMemo(
      () =>
        controlled || props.devices || !client.devices
          ? undefined
          : async (signal: AbortSignal) => (await client.devices!({ signal })).devices,
      [client, controlled, props.devices],
    ),
  );
  const hasTree = host?.slots.some((slot) => slot.name === 'sidebar.top');
  // Device-less runtime inventory is admin-only on the Hub. Resolve the
  // principal first so a non-admin never emits the probe (and its 403).
  const access = useWorkspaceAccess(client);
  const runtimes = useResource(
    useMemo(
      () =>
        controlled || !hasTree || !client.runtimes || !access.localAdminProbesAllowed
          ? undefined
          : (signal: AbortSignal) => client.runtimes!({ signal }),
      [client, controlled, hasTree, access.localAdminProbesAllowed],
    ),
  );
  const alerts = useResource(
    useMemo(
      () =>
        props.dismissals || !client.attentionDismissals
          ? undefined
          : (signal: AbortSignal) => client.attentionDismissals!({ signal }),
      [client, props.dismissals],
    ),
  );

  const stream = props.eventStream ?? host?.eventStream;
  const reload = catalog.load;
  const refreshDevices = inventory.load;
  const refreshAlerts = alerts.load;
  const [streamError, setStreamError] = useState('');
  const [streamRetryNonce, setStreamRetryNonce] = useState(0);
  useEffect(() => {
    setStreamError('');
    if (controlled || (!stream && !client.subscribe)) return;
    const owned = stream
      ? undefined
      : createSharedEventStream({ subscribe: client.subscribe!.bind(client) });
    const events = stream ?? owned!;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    function schedule() {
      if (scheduled) return;
      scheduled = setTimeout(() => {
        scheduled = undefined;
        void reload();
      }, 100);
    }
    const off = events.subscribe(
      (event) => {
        if (/^(session|turn|approval)\./.test(event.type)) schedule();
      },
      {
        onCatalog: () => {
          schedule();
          void refreshDevices();
        },
        onReady() {
          setStreamError('');
          schedule();
          void refreshDevices();
          void refreshAlerts();
        },
        onError: setStreamError,
      },
    );
    return () => {
      clearTimeout(scheduled);
      off();
      owned?.close();
    };
  }, [client, controlled, stream, reload, refreshDevices, refreshAlerts, streamRetryNonce]);

  const rawSessions = props.sessions ?? catalog.data?.sessions ?? empty.sessions;
  const rawDevices = props.devices ?? inventory.data ?? empty.devices;
  // A lost node cannot announce the end of a lease. Expire all its badges
  // together, including in a controlled sidebar with no polling owner.
  const [tick, setTick] = useState(0);
  const { sessions, devices, nextExpiry } = useMemo(() => {
    const now = Date.now();
    let nextExpiry = Infinity;
    function visible<T extends NonNullable<Session['device']>>(device: T) {
      if (!device.maintenance) return device;
      const deadline = maintenanceExpiry(device.maintenance);
      if (deadline <= now) return { ...device, maintenance: undefined };
      nextExpiry = Math.min(nextExpiry, deadline);
      return device;
    }
    let sessionsChanged = false;
    const nextSessions = rawSessions.map((session) => {
      if (!session.device?.maintenance) return session;
      const device = visible(session.device);
      if (device === session.device) return session;
      sessionsChanged = true;
      return { ...session, device };
    });
    let devicesChanged = false;
    const nextDevices = rawDevices.map((device) => {
      const updated = visible(device);
      if (updated !== device) devicesChanged = true;
      return updated;
    });
    return {
      sessions: sessionsChanged ? nextSessions : rawSessions,
      devices: devicesChanged ? nextDevices : rawDevices,
      nextExpiry,
    };
  }, [rawSessions, rawDevices, tick]);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.max(0, nextExpiry - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [nextExpiry]);
  const dismissals = props.dismissals ?? alerts.data;
  const state = useMemo<PierWebState>(
    () => ({
      sessions,
      selectedSessionId,
      devices,
      dismissals,
      catalogRevision: catalog.data?.catalog?.revision,
      runtimes: runtimes.data ?? empty.runtimes,
    }),
    [sessions, selectedSessionId, devices, dismissals, catalog.data, runtimes.data],
  );
  const refresh =
    props.onRefresh ??
    (controlled
      ? undefined
      : () => {
          if (!stream && streamError) setStreamRetryNonce((n) => n + 1);
          void reload(client.refreshCatalog && ((signal) => client.refreshCatalog!({ signal })));
          void refreshDevices();
          void refreshAlerts();
        });
  const binding = useRef<ReturnType<PierWebPluginRuntime['bindSidebar']> | undefined>(undefined);
  const next = {
    state,
    selectSession: onSelectSession,
    openNewSession: onNewSession,
    refreshCatalog: refresh,
  };
  useLayoutEffect(() => {
    binding.current = host?.bindSidebar(next);
    return () => binding.current?.dispose();
  }, [host]);
  useLayoutEffect(() => binding.current?.update(next));

  const [mutationError, setMutationError] = useState('');
  const [archiveError, setArchiveError] = useState('');
  const archivingRef = useRef(new Set<string>());
  const [archivingIds, setArchivingIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    setArchiveError('');
  }, [client]);
  const writing = useRef(Promise.resolve());
  function changeAlerts(write: () => Promise<Record<string, string>>) {
    writing.current = writing.current.then(async () => {
      setMutationError('');
      try {
        const saved = await write();
        await alerts.load(async () => saved);
      } catch (error) {
        setMutationError(formatError(error, 'Request failed'));
      }
    });
  }
  const dismiss =
    props.onDismissAttention ??
    (!props.dismissals && client.dismissAttention
      ? (items: readonly Session[]) =>
          void changeAlerts(() =>
            client.dismissAttention!(
              items.map((s) => ({ sessionId: s.id, updatedAt: attentionEventStamp(s) })),
            ),
          )
      : undefined);
  const restore =
    props.onRestoreAttention ??
    (!props.dismissals && client.restoreAttention
      ? (ids?: readonly string[]) => void changeAlerts(() => client.restoreAttention!(ids))
      : undefined);
  async function rename(id: string, title: string | null) {
    if (props.onRenameSession) await props.onRenameSession(id, title);
    else await client.renameSession(id, title);
    if (!controlled) await reload();
  }
  const archive =
    props.onArchiveSession || client.setSessionArchived
      ? async (id: string, archived: boolean) => {
          if (archivingRef.current.has(id)) return;
          archivingRef.current.add(id);
          setArchivingIds(new Set(archivingRef.current));
          setArchiveError('');
          try {
            if (props.onArchiveSession) await props.onArchiveSession(id, archived);
            else await client.setSessionArchived!(id, archived);
            if (!controlled) await reload();
          } catch (cause) {
            setArchiveError(formatError(cause, archived ? 'Archive failed' : 'Restore failed'));
          } finally {
            archivingRef.current.delete(id);
            setArchivingIds(new Set(archivingRef.current));
          }
        }
      : undefined;
  return {
    sessions,
    devices,
    dismissals,
    dismiss,
    restore,
    refresh,
    rename,
    archive,
    archivingIds,
    archiveError,
    loading: props.loading ?? (!controlled && !catalog.data && !catalog.error),
    refreshing: props.refreshing ?? catalog.pending,
    issues: props.issues ?? catalog.data?.issues ?? [],
    failure:
      props.failure ||
      (!controlled && catalog.error && !catalog.data ? catalog.error : undefined) ||
      inventory.error ||
      streamError,
    // Runtime inventory is optional context for plugin trees; a list failure
    // must never paint the main catalog with a red administrator error.
    // A failed background refresh keeps the cached catalog usable; surface it
    // as a soft note instead of a blocking red alert.
    notice:
      props.notice ?? (!controlled && catalog.error && catalog.data ? catalog.error : undefined),
    attentionError: props.attentionError || mutationError || alerts.error,
  };
}
