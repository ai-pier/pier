import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import {
  PierError,
  type Activity,
  type Adapter,
  type Approval,
  type Message,
  type NativeChange,
  type NativeSession,
  type PendingQuestion,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  SYNC_NEEDS_REVIEW_MS,
  SYNC_UNLINKED_GRACE_MS,
  TURN_END_HISTORY_GRACE_MS,
  evaluateSubmissionEvidence,
} from '../apps/web/src/submission-evidence.ts';
import { startFederatedDevice } from './fixtures/federated-device.ts';
import { editorValue } from './fixtures/editor.ts';

const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));

async function waitFor(check: () => Promise<boolean> | boolean, label: string, ms = 12_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(30);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createRecoveryAdapter(cwd: string) {
  let activity: Activity = { state: 'running' };
  let steerableTurnId: string | undefined = 'turn-1';
  let interruptibleTurnId: string | undefined = 'turn-1';
  let approvals: Approval[] = [];
  let pendingQuestions: PendingQuestion[] = [];
  let beforeSendReturn: ((reqId: string) => Promise<void>) | undefined;
  let sendCount = 0;
  const sentReqIds: string[] = [];
  const interruptedTurns: string[] = [];
  const decidedKeys: Array<{ key: string; decision: string }> = [];
  const answeredKeys: string[] = [];
  const messages: Message[] = [
    {
      id: 'm-u0',
      role: 'user',
      turnId: 'turn-1',
      text: 'Initial task',
      at: new Date(Date.now() - 60_000).toISOString(),
    },
    {
      id: 'm-a0',
      role: 'assistant',
      turnId: 'turn-1',
      text: 'Working...',
      at: new Date(Date.now() - 55_000).toISOString(),
    },
  ];
  const listeners = new Set<(c: NativeChange) => void>();
  const nativeId = 'e2-send-s1';
  const emit = (scope: 'session' | 'messages' = 'session') =>
    listeners.forEach((fn) => fn({ nativeId, scope }));
  const session = (): NativeSession => ({
    nativeId,
    title: 'E2 Recovery Session',
    cwd,
    updatedAt: new Date().toISOString(),
    activity,
  });

  const resetIdle = () => {
    activity = { state: 'idle' };
    steerableTurnId = undefined;
    interruptibleTurnId = undefined;
    approvals = [];
    pendingQuestions = [];
    emit('session');
  };
  const setTurnState = (
    state: Activity['state'],
    turnId: string,
    nextApprovals: Approval[] = [],
    nextQuestions: PendingQuestion[] = [],
  ) => {
    activity = { state };
    steerableTurnId = state === 'running' ? turnId : undefined;
    interruptibleTurnId = turnId;
    approvals = nextApprovals;
    pendingQuestions = nextQuestions;
    emit('session');
  };

  const adapter: Adapter = {
    agent: 'codex',
    supportsImageInput: true,
    supportsTurnDelivery: true,
    list: async () => [session()],
    lookup: async (id) => {
      if (id !== nativeId) throw new PierError('session_not_found', 'not found', 404);
      return session();
    },
    read: async (id) => {
      if (id !== nativeId) throw new PierError('session_not_found', 'not found', 404);
      return {
        session: session(),
        messages: [...messages],
        access: { mode: 'reply' as const },
        ...(steerableTurnId ? { steerableTurnId } : {}),
        ...(interruptibleTurnId ? { interruptibleTurnId } : {}),
        ...(approvals.length ? { approvals: [...approvals], canReview: true } : {}),
        ...(pendingQuestions.length ? { pendingQuestions: [...pendingQuestions] } : {}),
        turns: [
          {
            id: interruptibleTurnId ?? 'turn-1',
            status: activity.state === 'idle' ? 'completed' : 'running',
            startedAt: new Date(Date.now() - 60_000).toISOString(),
          },
        ],
      };
    },
    send: async (id, _text, _images, _settings, context) => {
      sendCount += 1;
      const reqId = context?.requestId ?? randomUUID();
      sentReqIds.push(reqId);
      if (beforeSendReturn) await beforeSendReturn(reqId);
      return {
        nativeId: id,
        turnId: context?.delivery?.turnId ?? steerableTurnId ?? `turn-${sendCount + 1}`,
        clientMessageId: reqId,
      };
    },
    interrupt: async (_id, turnId) => {
      if (!interruptibleTurnId || interruptibleTurnId !== turnId)
        throw new PierError('turn_changed', 'turn ended', 409);
      interruptedTurns.push(turnId);
      resetIdle();
    },
    inspectApprovals: async () => [...approvals],
    decideApproval: async (_id, key, decision) => {
      if (!approvals.some((a) => a.key === key))
        throw new PierError('approval_stale', 'stale', 409);
      decidedKeys.push({ key, decision });
      resetIdle();
    },
    answerQuestion: async (_id, response) => {
      if (!pendingQuestions.some((q) => q.key === response.key))
        throw new PierError('question_stale', 'stale', 409);
      answeredKeys.push(response.key);
      resetIdle();
    },
    observe: async (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  return {
    nativeId,
    adapter,
    setBeforeSendReturn: (fn?: (reqId: string) => Promise<void>) => {
      beforeSendReturn = fn;
    },
    getSendCount: () => sendCount,
    sentReqIds,
    interruptedTurns,
    decidedKeys,
    answeredKeys,
    commitUserMessage: (reqId: string, text: string, turnId = 'turn-1') => {
      messages.push({
        id: `m-${reqId}`,
        role: 'user',
        sourceMessageId: reqId,
        turnId,
        text,
        at: new Date().toISOString(),
      });
      emit('messages');
    },
    setRunning: (turnId: string) => setTurnState('running', turnId),
    setWaitingApproval: (turnId: string, key: string) =>
      setTurnState('waiting-approval', turnId, [
        {
          key,
          title: 'Run shell command',
          description: 'rm -rf dist',
          choices: ['accept', 'decline'],
        },
      ]),
    setWaitingInput: (turnId: string, key: string) =>
      setTurnState(
        'waiting-input',
        turnId,
        [],
        [
          {
            key,
            turnId,
            blocking: true,
            skip: 'decline',
            questions: [
              {
                id: 'target',
                title: 'Select environment',
                allowCustom: false,
                options: [
                  { label: 'Staging', value: 'staging' },
                  { label: 'Prod', value: 'prod' },
                ],
              },
            ],
          },
        ],
      ),
    setIdle: resetIdle,
  };
}

test(
  'E2-02 (W+N+R): slow ACK vs slow first-byte across 14.9s/15s/15.1s/30s/120s, reload preserves acceptedAt, cold daemon restart, and 120s needs-review without auto-resend',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const t0 = 1_700_000_000_000;
    const baseStrong = {
      status: 'success' as const,
      requestId: 'r-strong',
      clientId: 'r-strong',
      receiptTurnId: 'turn-1',
      deliveryMode: 'steer' as const,
      submittedAt: t0 - 20_000,
      acceptedAt: t0,
      linked: false,
      activeTurnIds: new Set(['turn-1']),
      sessionActivityState: 'running' as const,
    };
    for (const dt of [14_900, SYNC_UNLINKED_GRACE_MS, 15_100, 30_000, SYNC_NEEDS_REVIEW_MS - 1]) {
      const ev = evaluateSubmissionEvidence({ ...baseStrong, now: t0 + dt });
      assert.equal(ev.phase, 'awaiting-record');
      assert.equal(ev.unlinked, false);
      assert.equal(ev.canManage, true);
    }
    const at120 = evaluateSubmissionEvidence({ ...baseStrong, now: t0 + SYNC_NEEDS_REVIEW_MS });
    assert.equal(at120.phase, 'needs-review');
    assert.equal(at120.unlinked, false);
    const idleBase = {
      status: 'success' as const,
      requestId: 'r-idle',
      acceptedAt: t0,
      linked: false,
      sessionActivityState: 'idle' as const,
    };
    assert.equal(evaluateSubmissionEvidence({ ...idleBase, now: t0 + 14_900 }).unlinked, false);
    assert.equal(evaluateSubmissionEvidence({ ...idleBase, now: t0 + 15_000 }).unlinked, true);
    const endedBase = { ...baseStrong, activeTurnIds: new Set(['turn-2']) };
    assert.equal(
      evaluateSubmissionEvidence({ ...endedBase, now: t0 + TURN_END_HISTORY_GRACE_MS - 1 })
        .unlinked,
      false,
    );
    assert.equal(
      evaluateSubmissionEvidence({ ...endedBase, now: t0 + TURN_END_HISTORY_GRACE_MS }).unlinked,
      true,
    );

    const root = await mkdtemp(join(tmpdir(), 'pier-e2-02-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const stateDir = join(root, 'state');
    const harness = createRecoveryAdapter(root);
    let port = 0;
    const boot = async () => {
      const service = new PierService(
        [{ adapter: harness.adapter, source: 'e2-codex', identityNamespace: 'codex' }],
        () => true,
      );
      const journal = new SendJournal(stateDir);
      const app = buildServer({ service, journal, webRoot });
      const baseUrl = await app.listen({ host: '127.0.0.1', port });
      port = Number(new URL(baseUrl).port);
      return {
        app,
        journal,
        service,
        baseUrl,
        close: async () => {
          await app.close();
          journal.close();
        },
      };
    };
    let hub = await boot();
    t.after(() => hub.close());
    const sessionId = (await hub.service.list()).sessions[0]!.id;

    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.clock.install({ time: Date.now() });
    await page.addInitScript(
      (tok) => sessionStorage.setItem('ai-pier.token', tok),
      hub.journal.token,
    );
    await page.goto(`${hub.baseUrl}/#session=${encodeURIComponent(sessionId)}`);
    await page.getByTestId('reply-input').waitFor({ state: 'visible' });

    // Slow ACK across 14.9s / 15.0s / 15.1s -> still sending, 0 unlinked, 0 auto-resend
    let releaseAck!: () => void;
    const ackGate = new Promise<void>((resolve) => {
      releaseAck = resolve;
    });
    harness.setBeforeSendReturn(async () => {
      await ackGate;
    });
    await page.getByTestId('reply-input').fill('E2-02 slow ack message');
    await page.getByTestId('send').click();
    await waitFor(() => harness.getSendCount() === 1, 'slow ack reached adapter');
    for (const ms of [14_900, 100, 100]) {
      await page.clock.fastForward(ms);
      assert.equal(await page.getByTestId('unlinked-copies').count(), 0);
    }
    assert.equal(harness.getSendCount(), 1);
    releaseAck();
    harness.setBeforeSendReturn(undefined);
    await page
      .getByTestId('submission-phase-awaiting-record')
      .waitFor({ state: 'visible', timeout: 8_000 });
    harness.commitUserMessage(harness.sentReqIds[0]!, 'E2-02 slow ack message', 'turn-1');
    await page
      .getByTestId('submission-phase-awaiting-record')
      .waitFor({ state: 'detached', timeout: 8_000 });

    // Slow first-byte across 14.9s / 15.0s / 15.1s / 30s + cold restart & reload preserves acceptedAt + 120s needs-review
    await page.getByTestId('reply-input').fill('E2-02 slow first-byte steer');
    await page.getByTestId('send').click();
    await page
      .getByTestId('submission-phase-awaiting-record')
      .waitFor({ state: 'visible', timeout: 8_000 });
    const reqId2 = harness.sentReqIds[1]!;
    const readAcceptedAt = () =>
      page.evaluate((rid) => {
        for (const k of Object.keys(localStorage)) {
          if (k.includes(rid))
            return (JSON.parse(localStorage.getItem(k) ?? '{}') as { acceptedAt?: number })
              .acceptedAt;
        }
        return undefined;
      }, reqId2);
    const acceptedAtBefore = await readAcceptedAt();
    assert.ok(acceptedAtBefore && acceptedAtBefore > 0);
    for (const stepMs of [14_900, 100, 100, 14_900]) {
      await page.clock.fastForward(stepMs);
      assert.equal(await page.getByTestId('submission-phase-awaiting-record').count(), 1);
      assert.equal(await page.getByTestId('unlinked-copies').count(), 0);
    }
    await hub.close();
    hub = await boot();
    await page.reload();
    await page
      .getByTestId('submission-phase-awaiting-record')
      .waitFor({ state: 'visible', timeout: 8_000 });
    assert.equal(await readAcceptedAt(), acceptedAtBefore);
    await page.clock.fastForward(90_500);
    await page
      .getByTestId('submission-phase-needs-review')
      .waitFor({ state: 'visible', timeout: 8_000 });
    assert.equal(await page.getByTestId('unlinked-copies').count(), 0);
    assert.equal(harness.getSendCount(), 2);
    assert.deepEqual(pageErrors, []);
  },
);

test(
  'E2-05 (W): browser UI handles running interrupt, waiting-approval decline, waiting-input answer, stale-turn rejection, and terminal card cleanup',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e2-05-'));
    const harness = createRecoveryAdapter(root);
    const service = new PierService(
      [{ adapter: harness.adapter, source: 'e2-codex', identityNamespace: 'codex' }],
      () => true,
    );
    const journal = new SendJournal(join(root, 'state'));
    const app = buildServer({ service, journal, webRoot });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl, token: journal.token });
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(async () => {
      await browser.close();
      await app.close();
      journal.close();
      await rm(root, { recursive: true, force: true });
    });

    const sessionId = (await client.list()).sessions[0]!.id;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.addInitScript((tok) => sessionStorage.setItem('ai-pier.token', tok), journal.token);

    harness.setRunning('turn-1');
    await page.goto(`${baseUrl}/#session=${encodeURIComponent(sessionId)}`);
    await page.locator('.run-interrupt').waitFor({ state: 'visible' });
    await page.locator('.run-interrupt').click();
    await waitFor(() => harness.interruptedTurns.includes('turn-1'), 'turn-1 interrupted');
    harness.setRunning('turn-2');
    await assert.rejects(client.interrupt(sessionId, 'turn-1', randomUUID()), {
      code: 'turn_changed',
      status: 409,
    });
    assert.deepEqual(harness.interruptedTurns, ['turn-1']);

    harness.setWaitingApproval('turn-2', 'app-key-2');
    await page.reload();
    await page.getByTestId('approval-card').waitFor({ state: 'visible' });
    await page.getByTestId('approval-decision-decline').click();
    await page.getByTestId('approval-card').waitFor({ state: 'detached', timeout: 8_000 });
    assert.deepEqual(harness.decidedKeys, [{ key: 'app-key-2', decision: 'decline' }]);
    await assert.rejects(client.decide(sessionId, 'app-key-2', 'accept', randomUUID()), {
      code: 'approval_stale',
      status: 409,
    });

    harness.setWaitingInput('turn-3', 'q-key-3');
    await page.reload();
    await page.getByTestId('question-card').waitFor({ state: 'visible' });
    await page.locator('.question-option', { hasText: 'Staging' }).click();
    await page.locator('.question-card button[type="submit"]').click();
    await page.getByTestId('question-card').waitFor({ state: 'detached', timeout: 8_000 });
    assert.deepEqual(harness.answeredKeys, ['q-key-3']);
    await assert.rejects(
      client.answerQuestion(
        sessionId,
        { key: 'q-key-3', action: 'submit', answers: { target: ['prod'] } },
        randomUUID(),
      ),
      { code: 'question_stale', status: 409 },
    );
    assert.equal(await page.getByTestId('approval-card').count(), 0);
    assert.equal(await page.getByTestId('question-card').count(), 0);
    assert.deepEqual(pageErrors, []);
  },
);

test(
  'E2-08 (W+D+R): disconnect/stop before native arrival, after native accept, and before SSE commit recover cleanly across re-pair & restart with <=1 native write',
  { timeout: 90_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e2-08-'));
    const hubDir = join(root, 'hub');
    const nodeDir = join(root, 'node');
    t.after(() => rm(root, { recursive: true, force: true }));

    const hubHarness = createRecoveryAdapter(hubDir);
    hubHarness.setIdle();
    const nodeHarness = createRecoveryAdapter(nodeDir);
    nodeHarness.setIdle();

    let hubPort = 0;
    let nodePort = 0;
    let hubDev = await startFederatedDevice(hubHarness.adapter, hubDir, 'Hub', 'hub-src', hubPort);
    hubPort = Number(new URL(hubDev.url).port);
    let nodeDev = await startFederatedDevice(
      nodeHarness.adapter,
      nodeDir,
      'Node',
      'node-src',
      nodePort,
    );
    nodePort = Number(new URL(nodeDev.url).port);
    const stopDev = async (dev: Awaited<ReturnType<typeof startFederatedDevice>>) => {
      await dev.node.close();
      await dev.server.close();
      dev.journal.close();
    };
    t.after(async () => {
      await stopDev(nodeDev).catch(() => undefined);
      await stopDev(hubDev).catch(() => undefined);
    });

    const { link } = await hubDev.client.deviceInvitation(hubDev.url);
    await nodeDev.client.registerDevice(link);
    await waitFor(() => hubDev.hub.online(nodeDev.store.id), 'node connected');
    const remoteSessionId = (await hubDev.client.list()).sessions.find((s) =>
      Boolean(s.device),
    )!.id;

    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.addInitScript(
      (tok) => sessionStorage.setItem('ai-pier.token', tok),
      hubDev.journal.token,
    );
    await page.goto(`${hubDev.url}/#session=${encodeURIComponent(remoteSessionId)}`);
    await page.getByTestId('reply-input').waitFor({ state: 'visible' });

    // Cut 1: Stop Node before arrival -> guaranteed undelivered -> restart & re-pair -> user retries cleanly -> 1 write
    await stopDev(nodeDev);
    await waitFor(() => !hubDev.hub.online(nodeDev.store.id), 'node offline');
    const req1 = randomUUID();
    await assert.rejects(hubDev.client.send(remoteSessionId, 'cut-1-before-arrival', req1), {
      code: 'device_offline',
    });
    assert.equal(nodeHarness.getSendCount(), 0);
    await assert.rejects(hubDev.client.operation(req1), { code: 'operation_not_found' });
    nodeDev = await startFederatedDevice(
      nodeHarness.adapter,
      nodeDir,
      'Node',
      'node-src',
      nodePort,
    );
    await nodeDev.client.leaveDevice({ force: true });
    const { link: rePairLink } = await hubDev.client.deviceInvitation(hubDev.url);
    await nodeDev.client.registerDevice(rePairLink);
    await waitFor(() => hubDev.hub.online(nodeDev.store.id), 'node re-paired');
    const r1 = await hubDev.client.send(remoteSessionId, 'cut-1-before-arrival', req1);
    nodeHarness.commitUserMessage(req1, 'cut-1-before-arrival', r1.turnId);
    assert.equal(nodeHarness.getSendCount(), 1);

    // Cut 2: Node accepts native send once, then stops BEFORE returning response -> restart Hub+Node -> <=1 native write
    const req2 = randomUUID();
    nodeHarness.setBeforeSendReturn(async (rid) => {
      nodeHarness.commitUserMessage(rid, 'cut-2-after-native-accept', 'turn-cut-2');
      await stopDev(nodeDev);
    });
    await assert.rejects(hubDev.client.send(remoteSessionId, 'cut-2-after-native-accept', req2));
    nodeHarness.setBeforeSendReturn(undefined);
    assert.equal(nodeHarness.getSendCount(), 2);

    await stopDev(hubDev);
    hubDev = await startFederatedDevice(hubHarness.adapter, hubDir, 'Hub', 'hub-src', hubPort);
    nodeDev = await startFederatedDevice(
      nodeHarness.adapter,
      nodeDir,
      'Node',
      'node-src',
      nodePort,
    );
    await waitFor(() => hubDev.hub.online(nodeDev.store.id), 'node re-registered after restart');
    const op2 = await hubDev.client.operation(req2);
    assert.ok(op2.state === 'unknown' || op2.state === 'completed');
    const recovered = await hubDev.client.read(remoteSessionId);
    assert.ok(recovered.messages.some((m) => m.sourceMessageId === req2));
    assert.equal(nodeHarness.getSendCount(), 2);

    // Cut 3: Accepted by native, then SSE drops & Hub restarts before SSE commit reaches browser -> reload reconciles, 0 resend
    await page.reload();
    await page.getByTestId('reply-input').waitFor({ state: 'visible' });
    const postDone = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().includes('/messages'),
    );
    await page.getByTestId('reply-input').fill('cut-3-before-sse');
    await page.getByTestId('send').click();
    assert.equal((await postDone).status(), 200);
    await page.route('**/api/events*', (route) => route.abort('failed'));
    const req3 = nodeHarness.sentReqIds.at(-1)!;
    nodeHarness.commitUserMessage(req3, 'cut-3-before-sse', 'turn-cut-3');
    assert.equal(nodeHarness.getSendCount(), 3);

    await stopDev(hubDev);
    hubDev = await startFederatedDevice(hubHarness.adapter, hubDir, 'Hub', 'hub-src', hubPort);
    await waitFor(() => hubDev.hub.online(nodeDev.store.id), 'node back online after hub restart');
    await page.unroute('**/api/events*');
    await page.reload();
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.flow-msg-user, [data-role="user"]')].some((el) =>
          (el.textContent ?? '').includes('cut-3-before-sse'),
        ),
      undefined,
      { timeout: 12_000 },
    );
    assert.equal(await editorValue(page.getByTestId('reply-input')), '');
    assert.equal(nodeHarness.getSendCount(), 3);
    assert.deepEqual(pageErrors, []);
  },
);
