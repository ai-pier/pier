import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import type {
  Adapter,
  Detail,
  DetailReadOptions,
  Message,
  NativeSession,
} from '../packages/core/src/index.ts';
import { selectLatestPlan } from '../packages/core/src/timeline.ts';
import { selectConversation } from '../packages/core/src/agent-view.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { maxDeviceFrame } from '../apps/daemon/src/device-wire.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const run = promisify(execFile);

async function until(check: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('The fixture device did not connect.');
    await delay(25);
  }
}

test('conversation projection preserves the source history cursor without inventing earlier rows', () => {
  const detail: Detail = {
    session: {
      id: 'claude.source.' + randomUUID(),
      nativeId: randomUUID(),
      agent: 'claude',
      cwd: '/fixture',
      title: 'Latest source window',
      updatedAt: '2026-12-01T00:00:00Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [{ id: 'latest', role: 'user', text: 'Latest question' }],
    history: { before: 'source-issued-earlier-cursor' },
  };
  assert.equal(selectConversation(detail, 2).hasEarlier, true);
  assert.equal(selectConversation({ ...detail, history: {} }, 2).hasEarlier, false);
  assert.equal(selectConversation({ ...detail, messages: [] }, 2).hasEarlier, true);
});

test('conversation window splits same-turnId multi-answer wakeups cleanly across turns limits', () => {
  const detail: Detail = {
    session: {
      id: 'agy.source.' + randomUUID(),
      nativeId: randomUUID(),
      agent: 'agy',
      cwd: '/fixture',
      title: 'Background wakeup session',
      updatedAt: '2026-12-01T00:00:00Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    turns: [{ id: 'turn-0', status: 'completed', durationMs: 180_000 }],
    messages: [
      { id: 'u', turnId: 'turn-0', sourceMessageId: 'step-0', role: 'user', text: 'Monitor tasks' },
      {
        id: 't1',
        turnId: 'turn-0',
        role: 'tool',
        text: 'launch',
        presentation: { kind: 'tool', name: 'launch', status: 'completed' },
      },
      {
        id: 'a1',
        turnId: 'turn-0',
        sourceMessageId: 'step-2',
        role: 'assistant',
        phase: 'final_answer',
        text: 'Reply 1: jobs launched',
      },
      {
        id: 't2',
        turnId: 'turn-0',
        role: 'tool',
        text: 'poll',
        presentation: { kind: 'tool', name: 'poll', status: 'completed' },
      },
      {
        id: 'a2',
        turnId: 'turn-0',
        sourceMessageId: 'step-4',
        role: 'assistant',
        phase: 'final_answer',
        text: 'Reply 2: job A passed',
      },
      {
        id: 't3',
        turnId: 'turn-0',
        role: 'tool',
        text: 'finalize',
        presentation: { kind: 'tool', name: 'finalize', status: 'completed' },
      },
      {
        id: 'a3',
        turnId: 'turn-0',
        sourceMessageId: 'step-6',
        role: 'assistant',
        phase: 'final_answer',
        text: 'Reply 3: all done',
      },
    ],
  };

  const all = selectConversation(detail, 5);
  assert.equal(all.hasEarlier, false);
  assert.equal(all.exchanges.length, 3);
  assert.deepEqual(
    all.exchanges.map((e) => e.messages.map((m) => m.id)),
    [
      ['u', 't1', 'a1'],
      ['t2', 'a2'],
      ['t3', 'a3'],
    ],
  );
  const recentTwo = selectConversation(detail, 2);
  assert.equal(recentTwo.hasEarlier, true);
  assert.deepEqual(
    recentTwo.exchanges.map((e) => e.messages.map((m) => m.id)),
    [
      ['t2', 'a2'],
      ['t3', 'a3'],
    ],
  );
});

test(
  'HTTP and CLI conversation reads request native windows before crossing the device link',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-conversation-window-'));
    const nativeId = randomUUID();
    const native: NativeSession = {
      nativeId,
      cwd: root,
      title: 'Large source transcript',
      updatedAt: '2026-12-01T00:00:00Z',
      activity: { state: 'idle' },
    };
    const requests: DetailReadOptions[] = [];
    const largeOutput = 'x'.repeat(maxDeviceFrame + 128);
    const fullHistory: Message[] = [
      { id: 'old-question', role: 'user', text: largeOutput, turnId: 'old' },
      {
        id: 'old-plan',
        role: 'assistant',
        turnId: 'old',
        text: '',
        presentation: { kind: 'plan', steps: [{ text: 'Verify the result', status: 'pending' }] },
      },
      { id: 'old-answer', role: 'assistant', text: 'Old answer', turnId: 'old' },
    ];
    const latestPlan = selectLatestPlan(fullHistory);
    assert.ok(latestPlan);
    let answer = 'Latest answer';
    const toolRef = { turnId: 'latest', itemId: 'download', revision: 'a'.repeat(64) };
    const source: Adapter = {
      agent: 'claude',
      list: async () => [native],
      lookup: async (id) => {
        assert.equal(id, nativeId);
        return native;
      },
      read: async (id, options) => {
        assert.equal(id, nativeId);
        assert.ok(options?.recentTurns, 'A bounded public read must not load full native history.');
        assert.equal(options.toolBodies, 'on-demand', 'Tool summaries do not need raw output.');
        requests.push({ ...options });
        const latest: Message[] = [
          { id: 'previous-question', role: 'user', text: 'Previous question', turnId: 'previous' },
          { id: 'previous-answer', role: 'assistant', text: 'Previous answer', turnId: 'previous' },
          { id: 'latest-question', role: 'user', text: 'Latest question', turnId: 'latest' },
          {
            id: 'download',
            role: 'tool',
            text: 'Download archive',
            turnId: 'latest',
            presentation: {
              kind: 'tool',
              name: 'Download archive',
              status: 'completed',
              bodyRef: toolRef,
            },
          },
          {
            id: 'latest-answer',
            role: 'assistant',
            text: answer,
            turnId: 'latest',
            phase: 'final_answer',
          },
        ];
        return {
          session: native,
          access: { mode: 'reply' },
          latestPlan,
          messages: options.recentTurns === 1 ? latest.slice(2) : latest,
          history: { before: 'source-issued-earlier-cursor' },
        };
      },
      readHistory: async (id, request) => {
        assert.equal(request.before, 'source-issued-earlier-cursor');
        return {
          source: { nativeId: id, cwd: root },
          messages: [fullHistory[1]],
          latestPlan,
          history: {},
        };
      },
      send: async () => {
        throw new Error('This read-only fixture must never send.');
      },
    };
    assert.ok(Buffer.byteLength(JSON.stringify(fullHistory)) > maxDeviceFrame);

    async function setup(directory: string, name: string, adapters: Adapter[]) {
      const journal = new SendJournal(directory);
      const store = new DevicesStore(directory, name);
      const hub = new DeviceHub(store);
      const service = new FederatedService(
        adapters.map((adapter) => ({ adapter, source: join(root, 'native-profile') })),
        () => true,
        hub,
        journal,
      );
      const node = new DeviceNode(store, service, journal);
      const server = buildServer({ service, journal, hub, node });
      const url = await server.listen({ host: '127.0.0.1', port: 0 });
      await node.start();
      return {
        journal,
        store,
        hub,
        service,
        node,
        server,
        url,
        directory,
        client: new PierClient({ baseUrl: url, token: journal.token }),
      };
    }
    const center = await setup(join(root, 'center'), 'Center', []);
    let remote = await setup(join(root, 'node'), 'Node', [source]);
    t.after(async () => {
      await remote.server.close();
      await center.server.close();
      await rm(root, { recursive: true, force: true });
    });
    const invitation = await center.client.deviceInvitation(center.url);
    await remote.client.registerDevice(invitation.link);
    await until(() => center.hub.online(remote.store.id));
    const sourceId = remote.service.sourceAgents[0].prefix + '.' + nativeId;
    const id = remoteSession(remote.store.id, sourceId);
    const pairedId = remote.store.id;
    const pairing = remote.store.joined();

    // Direct reads use the public identity, without a preceding CLI list or show.
    const first = await center.client.readConversation(id, { turns: 2 });
    assert.ok(first.changed);
    assert.equal(first.conversation.session.id, id);
    assert.equal(first.conversation.session.nativeId, nativeId);
    assert.equal(first.conversation.access.mode, 'reply');
    assert.equal(first.conversation.hasEarlier, true);
    assert.equal(first.conversation.exchanges.length, 2);
    assert.deepEqual(first.conversation.latestPlan, latestPlan);
    assert.deepEqual(requests.at(-1), { recentTurns: 2, toolBodies: 'on-demand' });
    const detail = await center.client.read(id, { recentTurns: 1, toolBodies: 'on-demand' });
    assert.deepEqual(detail.latestPlan, latestPlan);
    assert.ok(!detail.messages.some((m) => m.id === latestPlan.messageId));
    assert.ok(detail.history?.before);
    const older = await center.client.readHistory(id, { before: detail.history.before, turns: 1 });
    assert.deepEqual(older.latestPlan, latestPlan);
    assert.match(JSON.stringify(first.conversation), /Download archive/);
    assert.ok(Buffer.byteLength(JSON.stringify(first)) < 32 * 1024);
    assert.ok(center.hub.online(pairedId));
    assert.deepEqual(requests.at(-1), { recentTurns: 1, toolBodies: 'on-demand' });
    assert.deepEqual(
      await center.client.readConversation(id, { turns: 2, ifRevision: first.revision }),
      { changed: false, revision: first.revision },
    );
    assert.ok(center.hub.online(pairedId));
    latestPlan.steps[0].status = 'completed';
    const planOnly = await center.client.readConversation(id, {
      turns: 2,
      ifRevision: first.revision,
    });
    assert.ok(planOnly.changed);
    assert.equal(planOnly.conversation.latestPlan?.steps[0].status, 'completed');
    assert.notEqual(planOnly.revision, first.revision);
    answer = 'Updated source answer';
    const changed = await center.client.readConversation(id, {
      turns: 2,
      ifRevision: planOnly.revision,
    });
    assert.ok(changed.changed);
    assert.notEqual(changed.revision, planOnly.revision);
    assert.match(JSON.stringify(changed.conversation), /Updated source answer/);
    assert.equal(changed.conversation.hasEarlier, true);
    const one = await center.client.readConversation(id, { turns: 1 });
    assert.ok(one.changed);
    assert.equal(one.conversation.exchanges.length, 1);
    assert.equal(one.conversation.hasEarlier, true);
    const defaultWindow = await center.client.readConversation(id);
    assert.ok(defaultWindow.changed);
    assert.equal(defaultWindow.conversation.exchanges.length, 2);
    assert.deepEqual(requests.at(-1), { recentTurns: 2, toolBodies: 'on-demand' });
    const readsBeforeInvalid = requests.length;
    await assert.rejects(center.client.readConversation(id, { turns: 0 }), {
      code: 'invalid_request',
    });
    assert.equal(requests.length, readsBeforeInvalid);

    const { stdout } = await run(
      process.execPath,
      [
        fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url)),
        'read',
        id,
        '--turns',
        '2',
      ],
      {
        env: {
          ...process.env,
          PIER_STATE_DIR: center.directory,
          PIER_PORT: new URL(center.url).port,
        },
        timeout: 15_000,
      },
    );
    const cli = JSON.parse(stdout);
    assert.equal(cli.conversation.session.id, id);
    assert.equal(cli.conversation.hasEarlier, true);
    assert.match(JSON.stringify(cli.conversation), /Updated source answer/);
    assert.ok(center.hub.online(pairedId));

    await remote.server.close();
    await until(() => !center.hub.online(pairedId));
    remote = await setup(join(root, 'node'), 'Node', [source]);
    assert.equal(remote.store.id, pairedId);
    assert.deepEqual(remote.store.joined(), pairing);
    await until(() => center.hub.online(pairedId));
    const fresh = await center.client.readConversation(id, { turns: 2 });
    assert.ok(fresh.changed);
    assert.equal(fresh.conversation.session.id, id);
    assert.equal(fresh.conversation.hasEarlier, true);
    assert.deepEqual(fresh.conversation.latestPlan, latestPlan);
    assert.ok(
      requests.every(
        (options) =>
          options.recentTurns && options.recentTurns <= 2 && options.toolBodies === 'on-demand',
      ),
    );
    assert.ok(center.hub.online(pairedId));

    // Local Node isolation flags survive federated read RPC and Hub annotation.
    const readDetail = async () => {
      const res = await center.server.inject({
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(id)}?turns=1&toolBodies=on-demand`,
        headers: { authorization: `Bearer ${center.journal.token}` },
      });
      assert.equal(res.statusCode, 200);
      return res.json<{ session: { visibility?: string; ephemeral?: boolean } }>();
    };
    remote.journal.setSessionIsolation(sourceId, { visibility: 'hidden', ephemeral: true });
    const remoteHidden = await readDetail();
    assert.equal(remoteHidden.session.visibility, 'hidden');
    assert.equal(remoteHidden.session.ephemeral, true);
    center.journal.setSessionIsolation(id, { visibility: 'normal', ephemeral: false });
    const hubAnnotated = await readDetail();
    assert.equal(hubAnnotated.session.visibility, 'hidden');
    assert.equal(hubAnnotated.session.ephemeral, true);
  },
);
