import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Adapter } from '../packages/core/src/index.ts';
import type {
  PierPlugin,
  PierPluginServerHost,
  PluginWorkspaceRole,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { parseSafeHubOrigin } from '../apps/web/src/environment.ts';

const runFile = promisify(execFile);
const cliPath = resolve('apps/daemon/src/cli.ts');

async function until(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(40);
  }
  throw new Error('Timeout waiting for: ' + label);
}

function emptyAdapter(): Adapter {
  return {
    agent: 'codex',
    async list() {
      return [];
    },
    async lookup() {
      throw new Error('no sessions');
    },
    async read() {
      throw new Error('no sessions');
    },
    async send() {
      return { nativeId: 'unused' };
    },
  };
}

test('PierPluginServerHost.getWorkspaceRole reflects standalone, hub, node, disconnected, revoked, and leave transitions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-workspace-role-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Bare server without DeviceHub reports { role: 'hub' }
  const bareDir = join(root, 'bare');
  let bareHost: PierPluginServerHost | undefined;
  const barePlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'role-probe-bare',
    name: 'Role Probe Bare',
    server(host) {
      bareHost = host;
    },
  };
  const bareJournal = new SendJournal(bareDir);
  const bareServer = buildServer({
    service: new PierService([{ adapter: emptyAdapter(), source: 'bare-src' }], () => true),
    journal: bareJournal,
    plugins: [barePlugin],
  });
  await bareServer.ready();
  t.after(() => bareServer.close());
  assert.ok(bareHost);
  assert.deepEqual(await bareHost.getWorkspaceRole(), { role: 'hub' });

  // 2. Real Hub + Node dynamic lifecycle
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  const hubJournal = new SendJournal(hubDir);
  const hubDevices = new DevicesStore(hubDir, 'Devbox Hub');
  const deviceHub = new DeviceHub(hubDevices);
  let hubPluginHost: PierPluginServerHost | undefined;
  const hubServer = buildServer({
    service: new FederatedService(
      [{ adapter: emptyAdapter(), source: 'hub-src' }],
      () => true,
      deviceHub,
      hubJournal,
    ),
    journal: hubJournal,
    hub: deviceHub,
    plugins: [
      {
        protocolVersion: 1,
        id: 'role-probe-hub',
        name: 'Role Probe Hub',
        server(host) {
          hubPluginHost = host;
        },
      },
    ],
  });
  const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });
  const hubClient = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });

  const nodeJournal = new SendJournal(nodeDir);
  const nodeDevices = new DevicesStore(nodeDir, 'Mac Node');
  const nodeHub = new DeviceHub(nodeDevices);
  const nodeService = new FederatedService(
    [{ adapter: emptyAdapter(), source: 'node-src' }],
    () => true,
    nodeHub,
    nodeJournal,
  );
  const deviceNode = new DeviceNode(nodeDevices, nodeService, nodeJournal);
  let nodePluginHost: PierPluginServerHost | undefined;
  const nodeServer = buildServer({
    service: nodeService,
    journal: nodeJournal,
    hub: nodeHub,
    node: deviceNode,
    plugins: [
      {
        protocolVersion: 1,
        id: 'role-probe-node',
        name: 'Role Probe Node',
        server(host) {
          nodePluginHost = host;
        },
      },
    ],
  });
  const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
  await deviceNode.start();
  const nodeClient = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });

  t.after(async () => {
    await nodeServer.close();
    await hubServer.close();
  });

  assert.ok(hubPluginHost);
  assert.ok(nodePluginHost);

  // Initially both report { role: 'hub' }
  const initialHubRole: PluginWorkspaceRole = await hubPluginHost.getWorkspaceRole();
  const initialNodeRole: PluginWorkspaceRole = await nodePluginHost.getWorkspaceRole();
  assert.deepEqual(initialHubRole, { role: 'hub' });
  assert.deepEqual(initialNodeRole, { role: 'hub' });

  // Pair Node -> Hub
  const pair = await hubClient.createDevicePairCode({ origin: hubUrl });
  await nodeClient.pairDeviceWithCode({ origin: hubUrl, code: pair.code });
  await until(() => deviceHub.online(nodeDevices.id), 'node connects to hub');
  await until(() => deviceNode.status() === 'connected', 'node reports connected');

  // Hub remains 'hub'; Node dynamically reports 'node' matching GET /api/devices
  assert.deepEqual(await hubPluginHost.getWorkspaceRole(), { role: 'hub' });
  const connectedRole = await nodePluginHost.getWorkspaceRole();
  assert.deepEqual(connectedRole, {
    role: 'node',
    hubId: hubDevices.id,
    hubOrigin: hubUrl,
    connection: 'connected',
  });
  const devicesApi = await nodeClient.devices();
  assert.equal(devicesApi.role, connectedRole.role);
  assert.equal(devicesApi.hub?.id, connectedRole.hubId);
  assert.equal(devicesApi.hub?.origin, connectedRole.hubOrigin);
  assert.equal(devicesApi.hub?.connection, connectedRole.connection);

  // Revoke Node on Hub -> Node transitions to 'revoked' (still role: 'node' until leave)
  await hubClient.revokeDevice(nodeDevices.id);
  await until(() => deviceNode.status() === 'revoked', 'node observes revoked');
  assert.deepEqual(await nodePluginHost.getWorkspaceRole(), {
    role: 'node',
    hubId: hubDevices.id,
    hubOrigin: hubUrl,
    connection: 'revoked',
  });

  // Leave Hub -> Node dynamically switches back to { role: 'hub' }
  await nodeClient.leaveDevice({ force: true });
  assert.deepEqual(await nodePluginHost.getWorkspaceRole(), { role: 'hub' });
  assert.equal((await nodeClient.devices()).role, 'hub');
});

test('pier open --print redirects to Hub in node mode, supports --local escape hatch, and preserves Hub mode', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-open-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const stateDir = join(root, 'state');
  const testPort = '45123';
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_STATE_DIR: stateDir,
    PIER_PORT: testPort,
  };
  delete baseEnv.SSH_CONNECTION;
  delete baseEnv.SSH_TTY;
  delete baseEnv.SSH_CLIENT;

  const runOpen = (...args: string[]) =>
    runFile(process.execPath, [cliPath, 'open', ...args], { env: baseEnv });

  // Verify --help advertises --local
  const helpRes = await runOpen('--help');
  assert.match(helpRes.stdout, /--local/);
  assert.match(helpRes.stdout, /打开本机节点运维页/);

  // 1. Hub mode (unjoined): zero regression
  const hubDefault = await runOpen('--print');
  const hubUrl = new URL(hubDefault.stdout.trim());
  assert.equal(hubUrl.origin, `http://127.0.0.1:${testPort}`);
  assert.equal(hubUrl.searchParams.get('open'), '1');
  assert.equal(hubUrl.searchParams.get('local'), null);
  assert.ok(new URLSearchParams(hubUrl.hash.slice(1)).get('invite'));
  assert.equal(hubDefault.stderr.trim(), '');

  // Hub mode with --local does not add unnecessary ?local=1
  const hubLocal = await runOpen('--local', '--print');
  const hubLocalUrl = new URL(hubLocal.stdout.trim());
  assert.equal(hubLocalUrl.origin, `http://127.0.0.1:${testPort}`);
  assert.equal(hubLocalUrl.searchParams.get('open'), '1');
  assert.equal(hubLocalUrl.searchParams.get('local'), null);
  assert.ok(new URLSearchParams(hubLocalUrl.hash.slice(1)).get('invite'));

  // 2. Join a Hub in persisted storage (Node mode)
  const joinedHubOrigin = 'https://devbox-hub.example.ts.net';
  const store = new DevicesStore(stateDir, 'MacBook Node');
  store.join({
    id: '11111111-2222-4333-8444-555555555555',
    origin: joinedHubOrigin,
    token: 't'.repeat(43),
  });
  store.close();

  // Node mode default: stdout is pure Hub origin (no #invite, no ?open=1), stderr has concise hint
  const nodeDefault = await runOpen('--print');
  assert.equal(nodeDefault.stdout.trim(), joinedHubOrigin);
  assert.doesNotMatch(nodeDefault.stdout, /invite=|open=1/);
  assert.match(
    nodeDefault.stderr,
    /当前设备为采集节点，已直接指向主汇总中心（如需节点本机运维页请加 --local）/,
  );

  // Node mode with --local: loopback URL with open=1&local=1#invite=...
  const nodeLocal = await runOpen('--local', '--print');
  const nodeLocalUrl = new URL(nodeLocal.stdout.trim());
  assert.equal(nodeLocalUrl.origin, `http://127.0.0.1:${testPort}`);
  assert.equal(nodeLocalUrl.searchParams.get('open'), '1');
  assert.equal(nodeLocalUrl.searchParams.get('local'), '1');
  assert.ok(new URLSearchParams(nodeLocalUrl.hash.slice(1)).get('invite'));
  assert.doesNotMatch(nodeLocal.stderr, /已直接指向主汇总中心/);

  // Node mode with explicit --origin: honors --origin without redirecting to joined hub
  const explicitOrigin = 'https://node-custom.example.com';
  const nodeExplicit = await runOpen('--origin', explicitOrigin, '--print');
  const nodeExplicitUrl = new URL(nodeExplicit.stdout.trim());
  assert.equal(nodeExplicitUrl.origin, explicitOrigin);
  assert.equal(nodeExplicitUrl.searchParams.get('open'), '1');
  assert.equal(nodeExplicitUrl.searchParams.get('local'), null);
  assert.ok(new URLSearchParams(nodeExplicitUrl.hash.slice(1)).get('invite'));
  assert.doesNotMatch(nodeExplicit.stderr, /已直接指向主汇总中心/);
});

test('parseSafeHubOrigin strictly permits only http: and https: URLs', () => {
  assert.equal(parseSafeHubOrigin('https://hub.example.com'), 'https://hub.example.com');
  assert.equal(parseSafeHubOrigin('  http://127.0.0.1:4477/pier  '), 'http://127.0.0.1:4477/pier');
  assert.equal(parseSafeHubOrigin('javascript:alert(1)'), undefined);
  assert.equal(parseSafeHubOrigin('JAVASCRIPT:void(0)'), undefined);
  assert.equal(parseSafeHubOrigin('data:text/html,<script>alert(1)</script>'), undefined);
  assert.equal(parseSafeHubOrigin('file:///etc/passwd'), undefined);
  assert.equal(parseSafeHubOrigin('https://user:pass@hub.example.com'), undefined);
  assert.equal(parseSafeHubOrigin('https://hub.example.com/\r\n'), undefined);
  assert.equal(parseSafeHubOrigin('https://hub.example.com/a\nb'), undefined);
  assert.equal(parseSafeHubOrigin('not-a-url'), undefined);
  assert.equal(parseSafeHubOrigin(''), undefined);
  assert.equal(parseSafeHubOrigin(undefined), undefined);
});
