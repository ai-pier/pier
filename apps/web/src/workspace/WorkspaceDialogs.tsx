import { lazy, Suspense } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import type { Session } from '@ai-pier/core';
import {
  PluginSlot,
  useCoordinatorAssistBridge,
  type CoordinatorAssistHandler,
} from '../plugin-host.ts';
import { invalidateDeviceQueries } from './device-queries.ts';

const Devices = lazy(() => import('../Devices.tsx').then((mod) => ({ default: mod.Devices })));
const ProvidersDialog = lazy(() =>
  import('../ProvidersDialog.tsx').then((mod) => ({ default: mod.ProvidersDialog })),
);
const ProtocolDrawer = lazy(() =>
  import('../ProtocolDrawer.tsx').then((mod) => ({ default: mod.ProtocolDrawer })),
);
const ShareDialog = lazy(() =>
  import('../ShareDialog.tsx').then((mod) => ({ default: mod.ShareDialog })),
);

/** Workspace-level modal surfaces; open state stays owned by `Workspace`. */
export function WorkspaceDialogs({
  api,
  isAdmin = true,
  shareTarget,
  onCloseShare,
  showProtocol,
  onCloseProtocol,
  showDevices,
  onCloseDevices,
  showProviders,
  onCloseProviders,
  onAssist,
}: {
  api: PierClient;
  isAdmin?: boolean;
  shareTarget: Session | null;
  onCloseShare(): void;
  showProtocol: boolean;
  onCloseProtocol(): void;
  showDevices: boolean;
  onCloseDevices(): void;
  showProviders: boolean;
  onCloseProviders(): void;
  onAssist?: CoordinatorAssistHandler;
}) {
  const cache = useQueryClient();
  const bridgeAssist = useCoordinatorAssistBridge();
  const resolvedAssist = onAssist ?? bridgeAssist;
  return (
    <>
      <Suspense fallback={null}>
        {shareTarget && <ShareDialog client={api} session={shareTarget} close={onCloseShare} />}

        {showProtocol && <ProtocolDrawer onClose={onCloseProtocol} />}

        {showDevices && (
          <Devices
            client={api}
            close={() => {
              onCloseDevices();
              invalidateDeviceQueries(cache);
            }}
          />
        )}

        {showProviders && (
          <ProvidersDialog
            client={api}
            close={onCloseProviders}
            isAdmin={isAdmin}
            onAssist={resolvedAssist}
          />
        )}
      </Suspense>

      <PluginSlot name="overlay" context={{}} />
    </>
  );
}
