import { Suspense } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import type { Session } from '@ai-pier/core';
import { AppErrorBoundary } from '../AppErrorBoundary.tsx';
import { lazyWithChunkRecovery } from '../chunk-recovery.ts';
import {
  PluginSlot,
  useCoordinatorAssistBridge,
  type CoordinatorAssistHandler,
} from '../plugin-host.ts';
import type { PwaInstallTarget } from '../pwa-install.ts';
import { invalidateDeviceQueries } from './device-queries.ts';

const Devices = lazyWithChunkRecovery(() =>
  import('../Devices.tsx').then((mod) => ({ default: mod.Devices })),
);
const InstallAppDialog = lazyWithChunkRecovery(() =>
  import('../InstallAppDialog.tsx').then((mod) => ({ default: mod.InstallAppDialog })),
);
const ProvidersDialog = lazyWithChunkRecovery(() =>
  import('../ProvidersDialog.tsx').then((mod) => ({ default: mod.ProvidersDialog })),
);
const ProtocolDrawer = lazyWithChunkRecovery(() =>
  import('../ProtocolDrawer.tsx').then((mod) => ({ default: mod.ProtocolDrawer })),
);
const ShareDialog = lazyWithChunkRecovery(() =>
  import('../ShareDialog.tsx').then((mod) => ({ default: mod.ShareDialog })),
);

/** Workspace-level modal surfaces; open state stays owned by `Workspace`. */
export function WorkspaceDialogs({
  api,
  isAdmin = true,
  onLoggedOut,
  shareTarget,
  onCloseShare,
  showProtocol,
  onCloseProtocol,
  showDevices,
  onCloseDevices,
  installDialog,
  onOpenInstallGuide,
  onCloseInstall,
  showProviders,
  onCloseProviders,
  onAssist,
}: {
  api: PierClient;
  isAdmin?: boolean;
  onLoggedOut?: () => void;
  shareTarget: Session | null;
  onCloseShare(): void;
  showProtocol: boolean;
  onCloseProtocol(): void;
  showDevices: boolean;
  onCloseDevices(): void;
  installDialog: PwaInstallTarget | null;
  onOpenInstallGuide(target: PwaInstallTarget): void;
  onCloseInstall(): void;
  showProviders: boolean;
  onCloseProviders(): void;
  onAssist?: CoordinatorAssistHandler;
}) {
  const cache = useQueryClient();
  const bridgeAssist = useCoordinatorAssistBridge();
  const resolvedAssist = onAssist ?? bridgeAssist;
  const dialogResetKey = `${shareTarget?.id ?? ''}:${showProtocol ? 1 : 0}:${showDevices ? 1 : 0}:${installDialog ?? ''}:${showProviders ? 1 : 0}`;
  const dismissActiveDialog = () => {
    if (shareTarget) onCloseShare();
    if (showProtocol) onCloseProtocol();
    if (showDevices) onCloseDevices();
    if (installDialog) onCloseInstall();
    if (showProviders) onCloseProviders();
  };
  return (
    <>
      <AppErrorBoundary
        variant="modal"
        section="workspace-dialogs"
        resetKey={dialogResetKey}
        onDismiss={dismissActiveDialog}
      >
        <Suspense fallback={null}>
          {shareTarget && <ShareDialog client={api} session={shareTarget} close={onCloseShare} />}

          {showProtocol && <ProtocolDrawer onClose={onCloseProtocol} />}

          {showDevices && (
            <Devices
              client={api}
              onOpenInstallGuide={onOpenInstallGuide}
              onLoggedOut={onLoggedOut}
              close={() => {
                onCloseDevices();
                invalidateDeviceQueries(cache);
              }}
            />
          )}

          {installDialog && (
            <InstallAppDialog client={api} initialTarget={installDialog} close={onCloseInstall} />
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
      </AppErrorBoundary>

      <PluginSlot name="overlay" context={{}} />
    </>
  );
}
