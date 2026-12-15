import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Adapter, NativeSession } from '../../packages/core/src/index.ts';
import { buildServer } from '../../apps/daemon/src/server.ts';
import { DeviceHub } from '../../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../../apps/daemon/src/journal.ts';

const [directory, cwd, nativeId, deliveries] = process.argv.slice(2);
assert.ok(directory && cwd && nativeId && deliveries && process.send);
const session: NativeSession = {
  nativeId,
  cwd,
  title: 'Crash fixture laptop',
  updatedAt: '2026-01-01T00:00:00Z',
};
const adapter: Adapter = {
  agent: 'codex',
  async list() {
    return [session];
  },
  async lookup(id) {
    assert.equal(id, nativeId);
    return session;
  },
  async read(id) {
    assert.equal(id, nativeId);
    return {
      session,
      access: { mode: 'reply' },
      messages: [{ id: 'origin', role: 'assistant', text: 'Origin history' }],
    };
  },
  async send(id, _text, _images, _settings, context) {
    assert.equal(id, nativeId);
    assert.ok(context?.requestId);
    // Persist proof that the origin was entered while leaving the receipt unconfirmed.
    await appendFile(deliveries, context.requestId + '\n');
    process.send!({ dispatched: context.requestId });
    return new Promise<never>(() => {});
  },
};
const journal = new SendJournal(directory);
const store = new DevicesStore(directory, 'Crash fixture laptop');
const hub = new DeviceHub(store);
const service = new FederatedService(
  [{ adapter, source: directory }],
  (record) => record.cwd === cwd,
  hub,
  journal,
);
const node = new DeviceNode(store, service, journal);
const app = buildServer({
  service,
  node,
  hub,
  journal,
  webRoot: fileURLToPath(new URL('../../apps/web/dist/', import.meta.url)),
});
process.once('disconnect', () => {
  void app.close();
});
const url = await app.listen({ host: '127.0.0.1', port: 0 });
await node.start();
process.send({ url });
