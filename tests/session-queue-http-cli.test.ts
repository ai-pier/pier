import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Activity,
  type Adapter,
  type Approval,
  type NativeChange,
  type NativeSession,
  type PendingQuestion,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginServerHost,
} from '../packages/core/src/plugin.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import { createCoreCliProgram } from '../apps/daemon/src/cli-program.ts';
import type { HubAuthPolicy } from '../apps/daemon/src/hub-policy.ts';

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

test('HTTP queue auth, authoritative sender, auto-queueing without 409, approval hold, cancel race, and CLI parity', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-queue-http-'));
  const targetNative = 'claude-target';
  const sourceNative = 'codex-lead';
  const readonlyNative = 'claude-readonly';
  let targetActivity: Activity = { state: 'running', since: '2026-12-24T12:00:00.000Z' };
  let targetApprovals: Approval[] = [];
  let targetQuestions: PendingQuestion[] = [];
  let notifyChange: ((change: NativeChange) => void) | undefined;
  let holdSendGate: Promise<void> | undefined;
  let releaseSendGate: (() => void) | undefined;
  let onSendEntered: (() => void) | undefined;
  const delivered: Array<{ nativeId: string; text: string; requestId?: string }> = [];

  const claudeAdapter: Adapter = {
    agent: 'claude',
    async observe(listener) {
      notifyChange = listener;
      return () => {
        notifyChange = undefined;
      };
    },
    async list(): Promise<NativeSession[]> {
      return [
        {
          nativeId: targetNative,
          title: 'Claude Worker',
          cwd: dir,
          updatedAt: '2026-12-24T12:00:00.000Z',
          activity: targetActivity,
        },
      ];
    },
    async lookup(id: string): Promise<NativeSession> {
      if (id !== targetNative) throw new PierError('session_not_found', '会话不存在', 404);
      return {
        nativeId: targetNative,
        title: 'Claude Worker',
        cwd: dir,
        updatedAt: '2026-12-24T12:00:00.000Z',
        activity: targetActivity,
      };
    },
    async read(id: string) {
      const session = await this.lookup(id);
      return {
        session,
        messages: [],
        approvals: targetApprovals,
        pendingQuestions: targetQuestions,
        access:
          targetActivity.state === 'running'
            ? {
                mode: 'read-only' as const,
                reason: '执行中',
                reasonCode: 'session_in_use' as const,
              }
            : { mode: 'reply' as const },
      };
    },
    async send(id, text, _images, _settings, context) {
      onSendEntered?.();
      if (holdSendGate) await holdSendGate;
      delivered.push({ nativeId: id, text, requestId: context?.requestId });
      return {
        nativeId: id,
        turnId: `turn-${delivered.length}`,
        clientMessageId: context?.requestId,
      };
    },
  };

  const codexAdapter: Adapter = {
    agent: 'codex',
    async list(): Promise<NativeSession[]> {
      return [
        {
          nativeId: sourceNative,
          title: '研发主控（权威标题）',
          cwd: dir,
          updatedAt: '2026-12-24T12:00:00.000Z',
          activity: { state: 'idle' },
        },
      ];
    },
    async lookup(id: string): Promise<NativeSession> {
      if (id !== sourceNative) throw new PierError('session_not_found', '会话不存在', 404);
      return {
        nativeId: sourceNative,
        title: '研发主控（权威标题）',
        cwd: dir,
        updatedAt: '2026-12-24T12:00:00.000Z',
        activity: { state: 'idle' },
      };
    },
    async read(id: string) {
      return {
        session: await this.lookup(id),
        messages: [],
        access: { mode: 'reply' as const },
      };
    },
    async send(id) {
      return { nativeId: id };
    },
  };

  const policy: HubAuthPolicy = {
    resolvePrincipal(req) {
      const auth = req.headers.authorization;
      if (auth === 'Bearer user-alice') {
        return { id: 'alice', role: 'user', metadata: { displayName: 'Alice Wang' } };
      }
      if (auth === 'Bearer user-bob') {
        return { id: 'bob', role: 'user', metadata: { displayName: 'Bob Lin' } };
      }
      return undefined;
    },
    authorizeSession(principal, _action, ctx) {
      // Alice owns targetSession, Bob has no access to it.
      return principal.id === 'alice' && ctx.sessionId.endsWith(targetNative);
    },
  };

  let allowReadonlyTarget = true;
  const readonlyAdapter: Adapter = {
    agent: 'claude',
    async list(): Promise<NativeSession[]> {
      return [
        {
          nativeId: readonlyNative,
          title: '受限会话（权限收回后不可写）',
          cwd: join(dir, 'restricted'),
          updatedAt: '2026-12-24T12:00:00.000Z',
          activity: { state: 'running' },
        },
      ];
    },
    async lookup(id: string): Promise<NativeSession> {
      if (id !== readonlyNative) throw new PierError('session_not_found', '会话不存在', 404);
      return {
        nativeId: readonlyNative,
        title: '受限会话（权限收回后不可写）',
        cwd: join(dir, 'restricted'),
        updatedAt: '2026-12-24T12:00:00.000Z',
        activity: { state: 'running' },
      };
    },
    async read(id: string) {
      return {
        session: await this.lookup(id),
        messages: [],
        access: { mode: 'read-only' as const, reason: '只读来源' },
      };
    },
    async send() {
      throw new PierError('read_only', '只读来源禁止发送', 403);
    },
  };

  const journal = new SendJournal(join(dir, 'state'));
  const service = new PierService(
    [
      { adapter: claudeAdapter, source: 'claude-src' },
      { adapter: codexAdapter, source: 'codex-src' },
      { adapter: readonlyAdapter, source: 'readonly-src' },
    ],
    (session) => session.cwd === dir || allowReadonlyTarget,
  );
  let pluginHost: PierPluginServerHost | undefined;
  const probePlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'test-system-queue-probe',
    name: 'Test System Queue Probe',
    version: '1.0.0',
    server(host) {
      pluginHost = host;
    },
  };
  const server = buildServer({ service, journal, policy, plugins: [probePlugin] });
  t.after(async () => {
    releaseSendGate?.();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const adminClient = new PierClient({ baseUrl, token: journal.token });
  const aliceClient = new PierClient({ baseUrl, token: 'user-alice' });
  const bobClient = new PierClient({ baseUrl, token: 'user-bob' });

  const listed = (await adminClient.list()).sessions;
  const targetId = listed.find((s) => s.nativeId === targetNative)!.id;
  const sourceId = listed.find((s) => s.nativeId === sourceNative)!.id;
  const readonlyId = listed.find((s) => s.nativeId === readonlyNative)!.id;

  // 1. Cross-session send to running Claude session auto-queues (HTTP 200, zero 409) with authoritative sender!
  const peerReqId = randomUUID();
  const peerReceipt = await adminClient.send(targetId, '请同步检查边界条件', peerReqId, {
    actor: 'agent',
    fromSessionId: sourceId,
    replyMode: 'send-back',
  });
  assert.equal(peerReceipt.queued, true);
  assert.ok(peerReceipt.queuedId);
  assert.equal(peerReceipt.queuePosition, 1);

  // Idempotent retry returns the exact same receipt without duplicating
  const peerReplay = await adminClient.send(targetId, '请同步检查边界条件', peerReqId, {
    actor: 'agent',
    fromSessionId: sourceId,
    replyMode: 'send-back',
  });
  assert.deepEqual(peerReplay, peerReceipt);

  // 2. Spoofed internal sender headers from external user client are completely ignored;
  //    server derives authoritative user sender with principal displayName.
  const spoofReqId = randomUUID();
  const aliceRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(targetId)}/messages`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer user-alice',
      'content-type': 'application/json',
      'x-pier-internal-origin': 'automation',
      'x-pier-internal-sender-kind': 'system',
      'x-pier-internal-sender-label': 'Fake System Admin',
    },
    body: JSON.stringify({ text: '来自 Alice 的排队追问', requestId: spoofReqId }),
  });
  const aliceBody = await aliceRes.text();
  assert.equal(aliceRes.status, 200, aliceBody);
  const aliceReceipt = JSON.parse(aliceBody) as {
    queued?: boolean;
    queuedId?: string;
    queuePosition?: number;
  };
  assert.equal(aliceReceipt.queued, true);
  assert.equal(aliceReceipt.queuePosition, 2);

  const queueSnapshot = await adminClient.sessionQueue(targetId);
  assert.equal(queueSnapshot.queueable, true);
  assert.equal(queueSnapshot.items.length, 2);
  assert.equal(queueSnapshot.items[0]!.sender?.kind, 'agent');
  assert.equal(queueSnapshot.items[0]!.sender?.label, '研发主控（权威标题）');
  assert.equal(queueSnapshot.items[0]!.sender?.sessionId, sourceId);
  assert.equal(queueSnapshot.items[0]!.sender?.agent, 'codex');
  assert.equal(queueSnapshot.items[0]!.sender?.replyMode, 'send-back');
  assert.equal(queueSnapshot.items[0]!.cancellable, true);
  assert.equal(queueSnapshot.items[1]!.sender?.kind, 'user');
  assert.equal(queueSnapshot.items[1]!.sender?.label, 'Alice Wang');

  // 3. Multi-tenant isolation: Bob cannot read or cancel Alice's session queue (403)
  await assert.rejects(bobClient.sessionQueue(targetId), (err: unknown) => {
    return (
      err instanceof PierClientError && err.status === 403 && err.code === 'session_access_denied'
    );
  });
  await assert.rejects(
    bobClient.cancelQueuedMessage(targetId, aliceReceipt.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'session_access_denied',
  );
  // Alice CAN read her own authorized session queue
  assert.equal((await aliceClient.sessionQueue(targetId)).items.length, 2);

  // 4. Share guest (reply mode) is denied queue read/cancel/enqueue and sees no queue fields in detail
  const grant = await adminClient.issueSessionGrant(targetId, { mode: 'reply', ttlSeconds: 600 });
  const guestClient = new PierClient({ baseUrl, token: grant.token });
  const guestDetail = await guestClient.read(targetId);
  assert.equal(guestDetail.queuedMessages, undefined);
  assert.equal(guestDetail.queueable, undefined);
  await assert.rejects(
    guestClient.sessionQueue(targetId),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'share_scope_denied',
  );
  await assert.rejects(
    guestClient.cancelQueuedMessage(targetId, peerReceipt.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'share_scope_denied',
  );
  await assert.rejects(
    guestClient.send(targetId, 'guest queue attempt', randomUUID(), { queueIfBusy: true }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'share_scope_denied',
  );

  // 5. Waiting-approval and waiting-input MUST NOT trigger premature drain!
  targetActivity = { state: 'waiting-approval', since: '2026-12-24T12:00:10.000Z' };
  targetApprovals = [
    { key: 'appr-1', title: 'Run shell', description: 'ls', choices: ['accept', 'decline'] },
  ];
  notifyChange?.({ nativeId: targetNative, scope: 'session' });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(delivered.length, 0, 'drainer must NOT dispatch while waiting-approval');

  targetApprovals = [];
  targetActivity = { state: 'waiting-input', since: '2026-12-24T12:00:15.000Z' };
  targetQuestions = [
    {
      key: 'q-1',
      turnId: 'turn-0',
      blocking: true,
      skip: 'decline',
      questions: [{ id: 'ans', title: 'Proceed?', allowCustom: true }],
    },
  ];
  notifyChange?.({ nativeId: targetNative, scope: 'session' });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(delivered.length, 0, 'drainer must NOT dispatch while waiting-input');

  // 6. CLI commands: `pier send --queue`, `pier queue <id>`, `pier queue cancel <id> <queuedId>`
  const runCli = async (args: string[]) => {
    let captured: unknown;
    const program = createCoreCliProgram({
      config: configuration({ PIER_PORT: new URL(baseUrl).port, PIER_STATE_DIR: dir }),
      base: baseUrl,
      client: () => adminClient,
      output: (val) => {
        captured = val;
      },
      exitOverride: true,
    });
    program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    await program.parseAsync(['node', 'pier', ...args]);
    return captured;
  };

  const cliSendRes = (await runCli([
    'send',
    targetId,
    '--queue',
    '--text',
    'CLI 显式排队消息',
  ])) as { queued?: boolean; queuedId?: string; queuePosition?: number };
  assert.equal(cliSendRes.queued, true);
  assert.equal(cliSendRes.queuePosition, 3);

  const cliQueueList = (await runCli(['queue', targetId, '--json'])) as {
    items: Array<{ id: string }>;
  };
  assert.equal(cliQueueList.items.length, 3);

  const cliCancelRes = (await runCli([
    'queue',
    'cancel',
    targetId,
    cliSendRes.queuedId!,
    '--json',
  ])) as { cancelled: boolean; queuedId: string };
  assert.equal(cliCancelRes.cancelled, true);
  assert.equal(cliCancelRes.queuedId, cliSendRes.queuedId);

  // Cancel Alice's item via SDK as well so only peerReceipt remains, then test dispatching cancel race (409)
  await aliceClient.cancelQueuedMessage(targetId, aliceReceipt.queuedId!);
  assert.equal((await adminClient.sessionQueue(targetId)).items.length, 1);

  holdSendGate = new Promise<void>((resolve) => {
    releaseSendGate = resolve;
  });
  let enteredDispatch!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    enteredDispatch = resolve;
  });
  onSendEntered = () => enteredDispatch();

  // Transition cleanly to idle -> drainer claims peerReceipt into `dispatching`
  targetQuestions = [];
  targetActivity = { state: 'idle' };
  notifyChange?.({ nativeId: targetNative, scope: 'session' });
  await enteredPromise;

  // Trying to cancel while `dispatching` MUST fail with 409 queue_dispatching
  await assert.rejects(
    adminClient.cancelQueuedMessage(targetId, peerReceipt.queuedId!),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 409 && err.code === 'queue_dispatching',
  );

  // Concurrent send while the first send holds SendJournal lock auto-queues without 409!
  const concurrentReqId = randomUUID();
  const concurrentReceipt = await adminClient.send(
    targetId,
    '并发抢锁自动排队消息',
    concurrentReqId,
  );
  assert.equal(concurrentReceipt.queued, true);
  assert.ok(concurrentReceipt.queuedId);

  // Plugin host.sendSystemMessage({ queueIfBusy: true, sender }) also queues cleanly while busy!
  assert.ok(pluginHost);

  // [P1] Runtime sender.kind whitelist guard: forged 'user' / 'agent' / unknown values MUST fail 400
  for (const invalidKind of ['user', 'agent', 'admin', ''] as const) {
    await assert.rejects(
      pluginHost!.sendSystemMessage(targetId, '伪造身份系统消息', randomUUID(), {
        queueIfBusy: true,
        sender: { kind: invalidKind as unknown as 'plugin', label: 'Fake' },
      }),
      (err: unknown) =>
        err instanceof PierError && err.status === 400 && err.code === 'invalid_request',
      `sendSystemMessage must reject forged sender.kind=${JSON.stringify(invalidKind)}`,
    );
  }

  // [P2] Fail-closed prepareSend precheck before enqueueSystem: unauthorized / invalid sessions MUST
  //      reject immediately instead of returning `queued: true` and failing asynchronously in drainer!
  allowReadonlyTarget = false;
  await assert.rejects(
    pluginHost!.sendSystemMessage(readonlyId, '发往受限会话的排队消息', randomUUID(), {
      queueIfBusy: true,
      sender: { kind: 'plugin', label: '系统巡检' },
    }),
    (err: unknown) => err instanceof PierError && err.status === 404,
    'unauthorized/restricted target must fail closed before queueing',
  );
  assert.equal(
    (await journal.sessionQueue.listActive(readonlyId)).length,
    0,
    'restricted target failure must leave zero rows in session_message_queue',
  );

  const missingSessionId = 'claude.000000000000000000000000.nonexistent';
  await assert.rejects(
    pluginHost!.sendSystemMessage(missingSessionId, '发往无效会话的排队消息', randomUUID(), {
      queueIfBusy: true,
      sender: { kind: 'system' },
    }),
    (err: unknown) => err instanceof PierError && err.status === 404,
    'invalid session target must fail closed with 404 before queueing',
  );
  assert.equal(
    (await journal.sessionQueue.listActive(missingSessionId)).length,
    0,
    'invalid session failure must leave zero rows in session_message_queue',
  );

  const sysReqId = randomUUID();
  const sysReceipt = await pluginHost!.sendSystemMessage(
    targetId,
    '定时巡检系统排队消息',
    sysReqId,
    {
      queueIfBusy: true,
      sender: { kind: 'cron', label: '巡检任务' },
    },
  );
  assert.equal(sysReceipt.queued, true);
  assert.ok(sysReceipt.queuedId);

  // Trusted plugin requestAs with senderKind: 'user' combines authoritative principal displayName + action label
  const trustedUserReqId = randomUUID();
  const trustedUserReceipt = await pluginHost!.requestAs<{
    queued?: boolean;
    queuedId?: string;
  }>(
    { id: 'alice', role: 'user', metadata: { displayName: 'Alice Wang' } },
    {
      origin: 'automation',
      senderKind: 'user',
      senderLabel: '人工拍板',
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(targetId)}/messages`,
      payload: {
        text: '人工拍板决定：继续推进',
        requestId: trustedUserReqId,
        delivery: { mode: 'queue' },
      },
    },
  );
  assert.equal(trustedUserReceipt.queued, true);
  assert.ok(trustedUserReceipt.queuedId);

  const busyQueue = await adminClient.sessionQueue(targetId);
  const sysItem = busyQueue.items.find((item) => item.id === sysReceipt.queuedId);
  assert.equal(sysItem?.sender?.kind, 'cron');
  assert.equal(sysItem?.sender?.label, '巡检任务');
  const trustedUserItem = busyQueue.items.find((item) => item.id === trustedUserReceipt.queuedId);
  assert.equal(trustedUserItem?.sender?.kind, 'user');
  assert.equal(trustedUserItem?.sender?.label, 'Alice Wang · 人工拍板');

  // Release first send -> all 4 messages deliver cleanly in FIFO order!
  onSendEntered = undefined;
  holdSendGate = undefined;
  releaseSendGate?.();

  await waitFor(() => delivered.length === 4);
  assert.match(delivered[0]!.text, /请同步检查边界条件/);
  assert.match(delivered[0]!.text, /<pier-peer-message /);
  assert.equal(delivered[1]!.text, '并发抢锁自动排队消息');
  assert.equal(delivered[2]!.text, '定时巡检系统排队消息');
  assert.equal(delivered[3]!.text, '人工拍板决定：继续推进');
  await waitFor(async () => (await adminClient.sessionQueue(targetId)).items.length === 0);
});

test('stale observedActivityState=running does not falsely queue sends after live session becomes idle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-queue-stale-busy-'));
  const nativeId = 'claude-stale-idle';
  let activity: Activity = { state: 'running', since: '2026-12-25T01:00:00.000Z' };
  const sentTexts: string[] = [];
  let pluginHost: PierPluginServerHost | undefined;

  const adapter: Adapter = {
    agent: 'claude',
    async list() {
      return [
        {
          nativeId,
          title: 'Stale Busy Target',
          cwd: dir,
          updatedAt: '2026-12-25T01:00:00.000Z',
          activity,
        },
      ];
    },
    async lookup(id) {
      if (id !== nativeId) throw new PierError('session_not_found', 'not found', 404);
      return {
        nativeId,
        title: 'Stale Busy Target',
        cwd: dir,
        updatedAt: '2026-12-25T01:00:00.000Z',
        activity,
      };
    },
    async read(id) {
      return {
        session: {
          nativeId: id,
          title: 'Stale Busy Target',
          cwd: dir,
          updatedAt: '2026-12-25T01:00:00.000Z',
          activity,
        },
        access: { mode: 'reply' },
        messages: [],
      };
    },
    async send(id, text) {
      sentTexts.push(text);
      return { nativeId: id, turnId: `turn-${sentTexts.length}` };
    },
  };

  const journal = new SendJournal(dir);
  const service = new PierService([{ source: dir, adapter, label: 'Claude' }], () => true);
  const probePlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'stale-busy-probe',
    name: 'Stale Busy Probe',
    server(host) {
      pluginHost = host;
    },
  };
  const server = buildServer({ journal, service, plugins: [probePlugin] });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });

  // Seed EventStore `observed.state = 'running'` via catalog scan while Turn 1 is active.
  const listed = await client.list();
  const sessionId = listed.sessions[0]!.id;
  await waitFor(async () => (await client.list()).sessions[0]?.activity.state === 'running');

  // Turn 1 finishes without emitting a native change event (leaving observed.state stale 'running').
  activity = { state: 'idle' };

  const humanReceipt = await client.send(sessionId, 'Turn 2 direct', randomUUID());
  assert.equal(humanReceipt.queued, undefined);
  assert.equal(humanReceipt.turnId, 'turn-1');

  const sysReceipt = await pluginHost!.sendSystemMessage(sessionId, 'System direct', randomUUID(), {
    queueIfBusy: true,
    sender: { kind: 'system', label: '回调' },
  });
  assert.equal(sysReceipt.queued, undefined);
  assert.equal(sysReceipt.turnId, 'turn-2');
  assert.deepEqual(sentTexts, ['Turn 2 direct', 'System direct']);
  assert.equal((await client.sessionQueue(sessionId)).items.length, 0);
});
