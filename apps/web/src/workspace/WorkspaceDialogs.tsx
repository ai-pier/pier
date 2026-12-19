import { useQueryClient } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import type { Session } from '@ai-pier/core';
import { PluginSlot } from '../plugin-host.ts';
import { Devices } from '../Devices.tsx';
import { ProvidersDialog } from '../ProvidersDialog.tsx';
import { ProtocolDrawer } from '../ProtocolDrawer.tsx';
import { ShareDialog } from '../ShareDialog.tsx';
import { invalidateDeviceQueries } from './device-queries.ts';

/** Workspace-level modal surfaces; open state stays owned by `Workspace`. */
export function WorkspaceDialogs({
  api,
  shareTarget,
  onCloseShare,
  showProtocol,
  onCloseProtocol,
  showDevices,
  onCloseDevices,
  showProviders,
  onCloseProviders,
}: {
  api: PierClient;
  shareTarget: Session | null;
  onCloseShare(): void;
  showProtocol: boolean;
  onCloseProtocol(): void;
  showDevices: boolean;
  onCloseDevices(): void;
  showProviders: boolean;
  onCloseProviders(): void;
}) {
  const cache = useQueryClient();
  return (
    <>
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

      {showProviders && <ProvidersDialog client={api} close={onCloseProviders} />}

      <PluginSlot name="overlay" context={{}} />
    </>
  );
}
