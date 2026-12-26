import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { type PierClient, pierMcpServers } from '../../packages/sdk/src/index.ts';
import type { Message } from '../../packages/core/src/index.ts';
import type { DevicesStore } from '../../apps/daemon/src/devices-store.ts';
import type { DeviceHub } from '../../apps/daemon/src/device-hub.ts';
import type { SendJournal } from '../../apps/daemon/src/journal.ts';
import { until } from './wait.ts';

type WorkspaceHost = {
  journal: SendJournal;
  url: string;
  client: PierClient;
  store: DevicesStore;
  hub: DeviceHub;
};

export async function verifyFederatedWorkspace({
  t,
  center,
  remote,
  nativeId,
  foreignId,
  hubSessionId,
  hubMessages,
  remoteMessages,
  setRemoteListFails,
}: {
  t: TestContext;
  center: WorkspaceHost;
  remote: WorkspaceHost;
  nativeId: string;
  foreignId: string;
  hubSessionId: string;
  hubMessages: Message[];
  remoteMessages: Message[];
  setRemoteListFails: (fails: boolean) => void;
}) {
  const remoteId = remote.store.id;
  // An MCP launched on the paired node follows the same center route as one on the hub.
  async function connectMcp(host: WorkspaceHost, access: 'read' | 'read-write') {
    const servers = pierMcpServers({
      access,
      command: process.execPath,
      args: [fileURLToPath(new URL('../../apps/daemon/src/cli.ts', import.meta.url))],
      env: { PIER_STATE_DIR: host.journal.directory, PIER_PORT: new URL(host.url).port },
    });
    const client = new Client({ name: 'workspace-test', version: '1' });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({ ...servers.pier_sessions, stderr: 'pipe' }));
    return client;
  }
  const readOnly = await connectMcp(remote, 'read');
  assert.deepEqual((await readOnly.listTools()).tools.map((tool) => tool.name).sort(), [
    'pier_tool_call',
    'pier_tools_search',
    'providers_list',
    'session_read',
    'session_wait',
    'sessions_find',
    'workspace_devices',
  ]);
  const deferredRead = (
    await readOnly.callTool({ name: 'pier_tools_search', arguments: { limit: 50 } })
  ).structuredContent as { tools: Array<{ name: string }> };
  assert.deepEqual(deferredRead.tools.map((tool) => tool.name).sort(), [
    'provider_models',
    'route_preference_list',
    'route_recommend',
    'session_shares_list',
  ]);
  const inventory = await remote.client.workspaceDevices();
  assert.ok(inventory.changed);
  assert.equal(inventory.workspaceId, center.store.id);
  assert.deepEqual(
    inventory.devices.map(({ id, role, online, sessionCount }) => ({
      id,
      role,
      online,
      sessionCount,
    })),
    [
      { id: center.store.id, role: 'center', online: true, sessionCount: 1 },
      { id: remoteId, role: 'node', online: true, sessionCount: 1 },
    ],
  );
  assert.deepEqual(
    (
      await readOnly.callTool({
        name: 'workspace_devices',
        arguments: { ifRevision: inventory.revision },
      })
    ).structuredContent,
    { changed: false, revision: inventory.revision },
  );
  assert.deepEqual(
    (await remote.client.find('Hub')).sessions,
    [],
    'local SDK find stays scoped to the local catalog',
  );
  const centerMatches = await remote.client.findWorkspaceSessions('Hub', {
    deviceId: center.store.id,
  });
  assert.ok(centerMatches.changed);
  assert.deepEqual(
    centerMatches.sessions.map(({ id }) => id),
    [hubSessionId],
  );
  const nodeMatches = await remote.client.findWorkspaceSessions('Laptop', { deviceId: remoteId });
  assert.ok(nodeMatches.changed);
  assert.deepEqual(
    nodeMatches.sessions.map(({ id }) => id),
    [foreignId],
  );
  const published = center.store.get(remoteId)!;
  center.store.snapshot(remoteId, published.sessions, published.issues);
  assert.deepEqual(
    await remote.client.findWorkspaceSessions('Laptop', {
      deviceId: remoteId,
      ifRevision: nodeMatches.revision,
    }),
    { changed: false, revision: nodeMatches.revision },
    'publishing identical catalog data keeps the revision',
  );
  const firstPage = await remote.client.findWorkspaceSessions(nativeId, { limit: 1 });
  assert.ok(firstPage.changed && firstPage.nextCursor);
  const secondPage = await remote.client.findWorkspaceSessions(nativeId, {
    limit: 1,
    cursor: firstPage.nextCursor,
  });
  assert.ok(secondPage.changed);
  assert.equal(secondPage.nextCursor, undefined);
  assert.deepEqual(
    new Set([...firstPage.sessions, ...secondPage.sessions].map(({ id }) => id)),
    new Set([hubSessionId, foreignId]),
  );
  await assert.rejects(
    remote.client.findWorkspaceSessions(nativeId, {
      deviceId: remoteId,
      cursor: firstPage.nextCursor,
    }),
    { code: 'invalid_search_cursor' },
  );
  const centerRead = await remote.client.readWorkspaceConversation(hubSessionId);
  assert.ok(centerRead.changed);
  assert.equal(centerRead.conversation.session.id, hubSessionId);
  const foundThroughNode = await readOnly.callTool({
    name: 'sessions_find',
    arguments: { query: nativeId },
  });
  assert.match(JSON.stringify(foundThroughNode.structuredContent), new RegExp(hubSessionId));
  assert.match(JSON.stringify(foundThroughNode.structuredContent), new RegExp(foreignId));
  await readOnly.close();
  const nodeMcp = await connectMcp(remote, 'read-write');
  const hubMcp = await connectMcp(center, 'read-write');
  const sentRequestId = randomUUID();
  const upward = await nodeMcp.callTool({
    name: 'session_send',
    arguments: {
      sessionId: hubSessionId,
      text: 'from Laptop to Hub',
      requestId: sentRequestId,
    },
  });
  assert.equal(upward.isError, undefined);
  assert.equal(hubMessages.at(-1)?.text, 'from Laptop to Hub');
  const operation = await nodeMcp.callTool({
    name: 'operation_get',
    arguments: { requestId: sentRequestId },
  });
  assert.equal((operation.structuredContent as { state?: string } | undefined)?.state, 'completed');
  const downward = await hubMcp.callTool({
    name: 'session_send',
    arguments: {
      sessionId: foreignId,
      text: 'from Hub to Laptop',
      requestId: randomUUID(),
    },
  });
  assert.equal(downward.isError, undefined);
  assert.equal(remoteMessages.at(-1)?.text, 'from Hub to Laptop');
  const readThroughNode = await nodeMcp.callTool({
    name: 'session_read',
    arguments: { sessionId: foreignId },
  });
  assert.match(JSON.stringify(readThroughNode.structuredContent), /from Hub to Laptop/);
  await nodeMcp.close();
  await hubMcp.close();
  setRemoteListFails(true);
  // Reconnect exchanges the last published catalog, including its observed source health.
  await remote.client.refreshCatalog();
  center.hub.disconnect(remoteId);
  await until(() => !center.hub.online(remoteId), 'source test disconnect');
  await until(() => center.hub.online(remoteId), 'source test reconnect');
  const partialCatalog = await center.client.list();
  assert.ok(
    partialCatalog.sessions.some((session) => session.id === foreignId),
    'a failed source must not erase its last complete catalog',
  );
  assert.ok(
    partialCatalog.issues.some(
      (issue) => issue.agent === 'codex' && issue.message.includes('Laptop'),
    ),
  );
  assert.deepEqual(
    await center.client.findWorkspaceSessions('Hub', {
      deviceId: center.store.id,
      ifRevision: centerMatches.revision,
    }),
    { changed: false, revision: centerMatches.revision },
    'another device failing does not affect this device page',
  );
  const stale = await center.client.findWorkspaceSessions('Laptop', {
    deviceId: remoteId,
    ifRevision: nodeMatches.revision,
  });
  assert.ok(stale.changed);
  assert.equal(stale.issues[0]?.deviceId, remoteId);
  assert.equal(stale.sessions[0]?.device?.sourceUnavailable, true);
  setRemoteListFails(false);
  await center.client.revokeDevice(remoteId);
  await until(() => !center.hub.online(remoteId), 'device revoked');
  await assert.rejects(center.client.read(foreignId), { code: 'session_not_found' });
  const remaining = await center.client.workspaceDevices({ ifRevision: inventory.revision });
  assert.ok(remaining.changed);
  assert.deepEqual(
    remaining.devices.map(({ id }) => id),
    [center.store.id],
  );
  const removed = await center.client.findWorkspaceSessions('Laptop', {
    deviceId: remoteId,
    ifRevision: stale.revision,
  });
  assert.ok(removed.changed);
  assert.deepEqual(removed.sessions, []);
}
