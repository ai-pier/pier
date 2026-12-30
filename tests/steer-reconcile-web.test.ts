import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import type { Adapter, Message, NativeChange, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { editorValue } from './fixtures/editor.ts';

function createSteerHarness(root: string) {
  let activityState: 'running' | 'idle' = 'running';
  let steerableTurnId: string | undefined = 'turn-1';
  let sendDelayMs = 0;
  let sendCount = 0;
  const messages: Message[] = [
    {
      id: 'm-init-user',
      role: 'user',
      turnId: 'turn-1',
      text: 'Start long running task',
      at: new Date(Date.now() - 60_000).toISOString(),
    },
    {
      id: 'm-init-assistant',
      role: 'assistant',
      turnId: 'turn-1',
      text: 'Working on it…',
      at: new Date(Date.now() - 55_000).toISOString(),
    },
  ];
  const listeners = new Set<(change: NativeChange) => void>();

  const sessionObj = (): NativeSession => ({
    nativeId: 'steer-s1',
    title: 'Long Running Steer Session',
    cwd: root,
    updatedAt: new Date().toISOString(),
    activity: { state: activityState },
  });

  const emitChange = (scope: 'session' | 'messages' = 'session') => {
    for (const listener of listeners) {
      listener({ nativeId: 'steer-s1', scope });
    }
  };

  const adapter: Adapter = {
    agent: 'codex',
    supportsTurnDelivery: true,
    async list() {
      return [sessionObj()];
    },
    async lookup(id) {
      if (id !== 'steer-s1') throw new Error('not_found');
      return sessionObj();
    },
    async read(id) {
      if (id !== 'steer-s1') throw new Error('not_found');
      return {
        session: sessionObj(),
        messages: [...messages],
        access: { mode: 'reply' },
        ...(steerableTurnId ? { steerableTurnId, interruptibleTurnId: steerableTurnId } : {}),
        turns: [
          {
            id: 'turn-1',
            status: activityState === 'running' ? 'running' : 'completed',
            startedAt: new Date(Date.now() - 60_000).toISOString(),
          },
        ],
      };
    },
    async send(id, _text, _images, _settings, context) {
      sendCount += 1;
      if (sendDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, sendDelayMs));
      }
      return {
        nativeId: id,
        turnId: context?.delivery?.turnId ?? steerableTurnId ?? 'turn-1',
        clientMessageId: context?.requestId,
      };
    },
    async create() {
      return { nativeId: 'steer-s1' };
    },
    async observe(onChange) {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
  };

  return {
    adapter,
    setSendDelayMs(ms: number) {
      sendDelayMs = ms;
    },
    getSendCount() {
      return sendCount;
    },
    commitUserMessage(requestId: string, text: string, turnId = 'turn-1') {
      messages.push({
        id: `msg-${requestId}`,
        role: 'user',
        sourceMessageId: requestId,
        turnId,
        text,
        at: new Date().toISOString(),
      });
      emitChange('messages');
    },
    completeTurn() {
      activityState = 'idle';
      steerableTurnId = undefined;
      emitChange('session');
    },
    resumeRunningTurn(turnId = 'turn-1') {
      activityState = 'running';
      steerableTurnId = turnId;
      emitChange('session');
    },
  };
}

test(
  'C21/C22/C23/C24/C31 real wall-clock Chromium E2E: slow ACK (>15s) and long active turn never falsely downgrade to local unlinked copy; turn-end missing record degrades cleanly and restores without resend',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-steer-reconcile-e2e-'));
    const harness = createSteerHarness(root);
    const service = new PierService(
      [{ adapter: harness.adapter, source: 'codex-fixture', identityNamespace: 'codex' }],
      () => true,
    );
    const journal = new SendJournal(join(root, 'state'));
    const app = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(async () => {
      await browser.close();
      await app.close();
      await rm(root, { recursive: true, force: true });
    });

    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.addInitScript(
      (token) => sessionStorage.setItem('ai-pier.token', token),
      journal.token,
    );

    const sessionId = (await service.list()).sessions[0]!.id;
    await page.goto(`${baseUrl}/#session=${encodeURIComponent(sessionId)}`);
    await page.getByTestId('reply-input').waitFor({ state: 'visible' });

    // --- C21: Slow ACK (16s > old 15s timeout), then authoritative record arrives ---
    harness.setSendDelayMs(16_000);
    let c21RequestId = '';
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/messages')) {
        try {
          const body = JSON.parse(req.postData() ?? '{}') as { requestId?: string; text?: string };
          if (body.text?.includes('C21 slow ack steer') && body.requestId) {
            c21RequestId = body.requestId;
          }
        } catch {
          // ignore non-JSON
        }
      }
    });

    const input = page.getByTestId('reply-input');
    await input.fill('C21 slow ack steer');
    await page.getByTestId('send').click();

    // At 15.2s while ACK is still in flight: still sending, ZERO unlinked-copies!
    await page.waitForTimeout(15_200);
    assert.equal(await page.getByTestId('unlinked-copies').count(), 0);

    // Wait for ACK at ~16s -> enters awaiting-record, NOT unlinked-copies!
    await page.getByTestId('submission-phase-awaiting-record').waitFor({
      state: 'visible',
      timeout: 8_000,
    });
    assert.equal(await page.getByTestId('unlinked-copies').count(), 0);
    assert.ok(c21RequestId, 'captured C21 requestId');

    // Commit authoritative message -> local preview settles cleanly
    harness.commitUserMessage(c21RequestId, 'C21 slow ack steer');
    await page.getByTestId('submission-phase-awaiting-record').waitFor({
      state: 'detached',
      timeout: 8_000,
    });
    assert.equal(await page.getByTestId('unlinked-copies').count(), 0);

    // --- C22 + C24: Fast ACK, active turn runs past 16s, reload preserves acceptedAt ---
    harness.setSendDelayMs(0);
    let c22RequestId = '';
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/messages')) {
        try {
          const body = JSON.parse(req.postData() ?? '{}') as { requestId?: string; text?: string };
          if (body.text?.includes('C22 long active turn steer') && body.requestId) {
            c22RequestId = body.requestId;
          }
        } catch {
          // ignore
        }
      }
    });

    await input.fill('C22 long active turn steer');
    await page.getByTestId('send').click();
    await page.getByTestId('submission-phase-awaiting-record').waitFor({
      state: 'visible',
      timeout: 5_000,
    });
    assert.ok(c22RequestId, 'captured C22 requestId');

    // Read persisted acceptedAt before reload (C24)
    const beforeReload = await page.evaluate((reqId) => {
      for (const key of Object.keys(localStorage)) {
        if (key.includes(reqId)) {
          return JSON.parse(localStorage.getItem(key) ?? '{}') as {
            acceptedAt?: number;
            receiptTurnId?: string;
            deliveryMode?: string;
          };
        }
      }
      return null;
    }, c22RequestId);
    assert.ok(beforeReload?.acceptedAt && beforeReload.acceptedAt > 0, 'acceptedAt persisted');
    assert.equal(beforeReload?.receiptTurnId, 'turn-1');
    assert.equal(beforeReload?.deliveryMode, 'steer');

    // Wait past 16s while turn-1 remains active: still awaiting-record, manual controls available, ZERO unlinked-copies!
    await page.waitForTimeout(16_000);
    assert.equal(await page.getByTestId('submission-phase-awaiting-record').count(), 1);
    assert.equal(await page.getByTestId('unlinked-copies').count(), 0);
    assert.equal(await page.getByTestId('submission-restore').count(), 1);
    assert.equal(await page.getByTestId('submission-remove').count(), 1);

    // Reload page (C24): acceptedAt must NOT reset and awaiting-record must remain intact
    await page.reload();
    await page.getByTestId('submission-phase-awaiting-record').waitFor({
      state: 'visible',
      timeout: 8_000,
    });
    const afterReload = await page.evaluate((reqId) => {
      for (const key of Object.keys(localStorage)) {
        if (key.includes(reqId)) {
          return JSON.parse(localStorage.getItem(key) ?? '{}') as { acceptedAt?: number };
        }
      }
      return null;
    }, c22RequestId);
    assert.equal(
      afterReload?.acceptedAt,
      beforeReload.acceptedAt,
      'reload must not reset acceptedAt',
    );

    // --- C23 + C31: Target turn ends and authoritative history updates WITHOUT message -> unlinked & safe restore ---
    const sendCountBeforeRestore = harness.getSendCount();
    harness.completeTurn();
    await page.getByTestId('unlinked-copies').waitFor({ state: 'visible', timeout: 10_000 });

    // Type a newer draft in composer before clicking Restore (C31)
    const composerAfterReload = page.getByTestId('reply-input');
    await composerAfterReload.fill('Newer draft text');
    await page.getByTestId('unlinked-copies').locator('.flow-sync-toggle').click();
    await page.getByTestId('unlinked-copy-restore').click();

    const restoredText = await editorValue(composerAfterReload);
    assert.ok(restoredText.includes('Newer draft text'), 'must preserve newer draft');
    assert.ok(
      restoredText.includes('C22 long active turn steer'),
      'must restore unlinked steer text',
    );
    assert.equal(
      harness.getSendCount(),
      sendCountBeforeRestore,
      'restore must never trigger an implicit resend',
    );
    assert.deepEqual(pageErrors, []);
  },
);
