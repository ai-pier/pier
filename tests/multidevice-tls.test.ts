import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Adapter } from '../packages/core/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { until } from './fixtures/wait.ts';

test(
  'pinned HTTPS pairing authenticates the hub before sending credentials and connects over WSS',
  { timeout: 30000 },
  async (t) => {
    const { execFileSync } = await import('node:child_process');
    const { readFile } = await import('node:fs/promises');
    const { createServer } = await import('node:https');
    const { certificatePin, pairRequest } = await import('../apps/daemon/src/device-tls.ts');
    const { joinHub } = await import('../apps/daemon/src/device-pairing.ts');
    const root = await mkdtemp(join(tmpdir(), 'pier-device-tls-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(root, 'key.pem'),
        '-out',
        join(root, 'cert.pem'),
        '-subj',
        '/CN=localhost',
        '-days',
        '1',
      ],
      { stdio: 'ignore' },
    );
    const key = await readFile(join(root, 'key.pem'));
    const cert = await readFile(join(root, 'cert.pem'));
    let delivered = 0;
    const impostor = createServer({ key, cert }, (_req, res) => {
      delivered++;
      res.end('{}');
    });
    await new Promise<void>((resolve) => impostor.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => impostor.close(() => resolve())));
    const address = impostor.address();
    assert.ok(address && typeof address !== 'string');
    await assert.rejects(
      pairRequest(
        `https://127.0.0.1:${address.port}`,
        { secret: 'must-not-arrive' },
        'A'.repeat(43),
      ),
    );
    assert.equal(delivered, 0);
    async function setup(dir: string, center: boolean) {
      const journal = new SendJournal(dir);
      const store = new DevicesStore(dir, center ? 'Hub' : 'Node');
      const hub = new DeviceHub(store, center ? certificatePin(cert) : undefined);
      const adapter: Adapter = {
        agent: 'codex',
        async list() {
          return [];
        },
        async lookup() {
          throw new Error('unexpected lookup');
        },
        async read() {
          throw new Error('unexpected read');
        },
        async send() {
          throw new Error('unexpected send');
        },
      };
      const service = new FederatedService([{ adapter, source: dir }], () => true, hub, journal);
      const node = new DeviceNode(store, service, journal);
      const server = buildServer({
        service,
        journal,
        hub,
        node,
        ...(center && { tls: { key, cert } }),
      });
      const url = await server.listen({ host: '127.0.0.1', port: 0 });
      await node.start();
      return { journal, store, hub, node, server, url };
    }
    const hub = await setup(join(root, 'hub'), true);
    const node = await setup(join(root, 'node'), false);
    t.after(async () => {
      await hub.server.close();
      await node.server.close();
    });
    // Issue through the same API as the UI, without disabling TLS verification globally.
    const invite = await hub.server.inject({
      method: 'POST',
      url: '/api/devices/invitation',
      headers: { authorization: `Bearer ${hub.journal.token}` },
      payload: { origin: hub.url },
    });
    assert.equal(invite.statusCode, 200);
    const link = invite.json().link as string;
    assert.equal(new URL(link).searchParams.get('pin'), certificatePin(cert));
    await joinHub(node.store, link);
    await node.node.start();
    await until(() => hub.hub.online(node.store.id), 'pinned WSS connection');
    assert.equal(node.node.status(), 'connected');
    await hub.hub.revoke(node.store.id);
    await until(() => node.node.status() === 'revoked', 'revoked node acknowledges status');
    await node.node.leaveRevoked();
    assert.equal(node.store.joined(), undefined);
  },
);
