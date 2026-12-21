import { fileURLToPath } from 'node:url';
import type { Adapter } from '../../packages/core/src/index.ts';
import { PierClient } from '../../packages/sdk/src/index.ts';
import { SendJournal } from '../../apps/daemon/src/journal.ts';
import { DevicesStore } from '../../apps/daemon/src/devices-store.ts';
import { DeviceHub } from '../../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../../apps/daemon/src/device-node.ts';
import { FederatedService } from '../../apps/daemon/src/federated-service.ts';
import { buildServer } from '../../apps/daemon/src/server.ts';

export async function startFederatedDevice(
  adapter: Adapter,
  directory: string,
  title: string,
  source: string,
  port = 0,
) {
  const journal = new SendJournal(directory);
  const store = new DevicesStore(directory, title);
  const hub = new DeviceHub(store);
  const service = new FederatedService([{ adapter, source }], () => true, hub, journal);
  const node = new DeviceNode(store, service, journal);
  const server = buildServer({
    service,
    journal,
    hub,
    node,
    webRoot: fileURLToPath(new URL('../../apps/web/dist/', import.meta.url)),
  });
  const url = await server.listen({ host: '127.0.0.1', port });
  await node.start();
  return {
    journal,
    store,
    hub,
    service,
    node,
    server,
    url,
    client: new PierClient({ baseUrl: url, token: journal.token }),
  };
}
