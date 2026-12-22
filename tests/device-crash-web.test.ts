import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { editorValue } from './fixtures/editor.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  const [, signal] = await exited;
  assert.equal(signal, 'SIGKILL');
}

test(
  'the browser resolves an interrupted remote operation after the original service restarts',
  { timeout: 35000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'pier-crash-web-'));
    const state = join(cwd, 'origin');
    const deliveries = join(cwd, 'dispatch-log');
    const nativeId = randomUUID();
    const journal = new SendJournal(join(cwd, 'center'));
    const hub = new DeviceHub(new DevicesStore(journal.directory));
    const service = new FederatedService(
      [
        {
          source: 'empty-center',
          adapter: {
            agent: 'codex',
            async list() {
              return [];
            },
            async lookup() {
              return assert.fail('the center has no native session');
            },
            async read() {
              return assert.fail('the center has no native session');
            },
            async send() {
              return assert.fail('the center must not receive the send');
            },
          },
        },
      ],
      () => false,
      hub,
      journal,
    );
    const server = buildServer({
      service,
      journal,
      hub,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let origin: ChildProcess | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    t.after(async () => {
      await browser?.close();
      if (origin) await stop(origin);
      await server.close();
      await rm(cwd, { recursive: true, force: true });
    });
    async function startOrigin() {
      const child = fork(
        new URL('./fixtures/crash-device.ts', import.meta.url),
        [state, cwd, nativeId, deliveries],
        {
          execArgv: [],
          silent: true,
        },
      );
      origin = child;
      let stderr = '';
      child.stderr?.on('data', (chunk) => {
        stderr = (stderr + chunk).slice(-2000);
      });
      const [ready] = await Promise.race([
        once(child, 'message'),
        once(child, 'exit').then(([code]) => {
          throw new Error(`Source exited before listening: ${code}\n${stderr}`);
        }),
      ]);
      assert.equal(typeof ready.url, 'string');
      return { child, url: ready.url as string };
    }
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    const source = await startOrigin();
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(url + '/?open=1#invite=' + journal.issueAccessLink());
    const sourcePage = await browser.newPage();
    sourcePage.setDefaultTimeout(10000);
    const sourceJournal = new SendJournal(state);
    const invite = sourceJournal.issueAccessLink();
    sourceJournal.close();
    await sourcePage.goto(source.url + '/?open=1#invite=' + invite);
    const inviteRes = await fetch(url + '/api/devices/invitation', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + journal.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ origin: url }),
    });
    assert.equal(inviteRes.status, 200);
    const { link: pairing } = (await inviteRes.json()) as { link: string };
    await sourcePage.getByRole('button', { name: '设备', exact: true }).click();
    await sourcePage.getByLabel('输入设备配对链接').fill(pairing);
    await sourcePage.getByRole('button', { name: '加入工作区' }).click();
    await sourcePage.getByText('已加入工作区：', { exact: false }).waitFor();
    await sourcePage.close();
    await page.getByTestId('session-row').filter({ hasText: 'Crash fixture laptop' }).click();
    const input = page.getByTestId('reply-input');
    const transcript = page.getByTestId('transcript');
    await transcript.getByText('Origin history', { exact: true }).waitFor();
    await input.fill('保留这条待核对的消息');
    const started = once(source.child, 'message');
    const pending = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/messages'),
    );
    await page.getByTestId('send').click();
    const [{ dispatched }] = await started;
    assert.equal(typeof dispatched, 'string');
    const journalBefore = new SendJournal(state);
    try {
      assert.equal(journalBefore.operation(dispatched).state, 'submitted');
    } finally {
      journalBefore.close();
    }
    await stop(source.child);
    assert.equal((await (await pending).json()).error.code, 'delivery_unknown');
    await page.getByText('原设备已离线，当前显示已读取的会话记录。', { exact: true }).waitFor();
    await transcript.getByText('Origin history', { exact: true }).waitFor();

    const lookup = page.waitForResponse(
      (response) => response.url().endsWith('/operations/' + dispatched) && response.ok(),
    );
    await startOrigin();
    const operation = await (await lookup).json();
    assert.equal(operation.requestId, dispatched);
    assert.equal(operation.state, 'unknown');
    assert.equal(operation.error.code, 'delivery_unknown');
    const verify = page.getByRole('button', { name: '已核对未送达，重新编辑' });
    await verify.waitFor();
    await page.getByText('送达结果待核对', { exact: true }).waitFor();
    assert.equal(await editorValue(input), '保留这条待核对的消息');
    assert.equal(await page.getByTestId('send').isDisabled(), true);
    await page.reload();
    await verify.waitFor();
    await page.getByText('送达结果待核对', { exact: true }).waitFor();
    assert.equal(await editorValue(input), '保留这条待核对的消息');
    assert.equal(await readFile(deliveries, 'utf8'), dispatched + '\n');
  },
);
