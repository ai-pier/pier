import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import type {
  Adapter,
  PierMcpAccess,
  NativeSession,
  ReplyImage,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

test(
  'new session preserves origin and first text with image through the Web and fresh API',
  { timeout: 45_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-create-'));
    const saved: {
      session: NativeSession;
      text: string;
      images: readonly ReplyImage[];
      mode?: string;
      model?: string;
      effort?: string;
      pierMcp?: PierMcpAccess;
    }[] = [];
    const followed: string[] = [];
    const adapter: Adapter = {
      agent: 'workflow',
      supportsImageInput: true,
      supportsPierMcp: true,
      async createModels(cwd) {
        assert.equal(cwd, root);
        return {
          models: [
            {
              id: 'fixture-model',
              name: 'Fixture Model',
              efforts: [{ id: 'high', description: '' }],
            },
          ],
        };
      },
      async replyModels() {
        return {
          models: [
            {
              id: 'fixture-model',
              name: 'Fixture Model',
              efforts: [{ id: 'high', description: '' }],
            },
          ],
        };
      },
      async permissionModes() {
        return [
          {
            id: 'bypassPermissions',
            label: '完全访问',
            description: '不逐项授权',
            requiresConfirmation: true,
          },
        ];
      },
      async create(cwd, text, images = [], settings, options) {
        const session = {
          nativeId: randomUUID(),
          title: 'New fixture',
          cwd,
          updatedAt: new Date().toISOString(),
        };
        saved.push({
          session,
          text,
          images,
          mode: settings?.permissionMode,
          model: settings?.model,
          effort: settings?.effort,
          pierMcp: options?.pierMcp,
        });
        return { nativeId: session.nativeId };
      },
      async list() {
        return saved.map((entry) => entry.session);
      },
      async lookup(id) {
        const entry = saved.find((item) => item.session.nativeId === id);
        assert.ok(entry);
        return entry.session;
      },
      async read(id) {
        const entry = saved.find((item) => item.session.nativeId === id);
        assert.ok(entry);
        return {
          session: entry.session,
          access: { mode: 'reply' },
          canConfigureReply: true,
          messages: [{ id: 'first', role: 'user', text: entry.text }],
        };
      },
      async send(id, _text, _images, settings) {
        followed.push(settings?.permissionMode ?? '');
        return { nativeId: id };
      },
    };
    const service = () =>
      new PierService(
        [{ adapter, source: 'workflow-fixture', identityNamespace: 'claude' }],
        ({ cwd }) => cwd === root,
      );
    const journal = new SendJournal(join(root, 'state'));
    const app = buildServer({
      service: service(),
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
    const page = await browser.newPage();
    await page.addInitScript(
      (token) => sessionStorage.setItem('ai-pier.token', token),
      journal.token,
    );
    await page.goto(baseUrl);
    await page.getByRole('button', { name: '新建', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新建会话' });
    await dialog.getByLabel('本机工作目录').fill(root);
    await dialog.getByTestId('new-session-exec-trigger').click();
    const execPanel = page.getByTestId('execution-panel');
    await execPanel.getByTestId('exec-runtime-workflow').click();
    page.once('dialog', (confirmation) => confirmation.accept());
    await execPanel.getByRole('menuitemradio', { name: /完全访问/ }).click();
    await execPanel.getByRole('button', { name: 'Fixture Model' }).click();
    await execPanel.getByRole('button', { name: '高', exact: true }).click();
    await page.keyboard.press('Escape');
    const mcp = dialog.getByRole('checkbox', { name: /接入跨设备会话/ });
    await mcp.waitFor();
    assert.equal(await mcp.isChecked(), false);
    await mcp.check();
    await dialog.getByLabel('首条消息').fill('Please inspect this screenshot.');
    await dialog.locator('input[type=file]').setInputFiles({
      name: 'screen.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGMQa3KGIwbiOABhUw2xXNfuuQAAAABJRU5ErkJggg==',
        'base64',
      ),
    });
    await dialog.getByText('screen.png').waitFor();
    const requestPromise = page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().endsWith('/api/sessions'),
    );
    await dialog.getByRole('button', { name: '创建并发送' }).click();
    const request = await requestPromise;
    const submitted = request.postDataJSON();
    await dialog.waitFor({ state: 'hidden' });
    await page
      .getByTestId('transcript')
      .getByText('Please inspect this screenshot.', { exact: true })
      .waitFor();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].images.length, 1);
    assert.equal(saved[0].mode, 'bypassPermissions');
    assert.equal(saved[0].model, 'fixture-model');
    assert.equal(saved[0].effort, 'high');
    assert.equal(saved[0].pierMcp, 'read-write');
    const id = new URL(page.url()).hash.match(/session=([^&]+)/)?.[1];
    assert.ok(id);
    const client = new PierClient({ baseUrl, token: journal.token });
    assert.equal((await client.read(decodeURIComponent(id))).session.agent, 'workflow');
    const receipt = await client.create('workflow', root, submitted.text, submitted.requestId, {
      images: submitted.images,
      settings: submitted.settings,
      pierMcp: 'read-write',
    });
    assert.equal(receipt.sessionId, decodeURIComponent(id));
    assert.equal(saved.length, 1);
    await assert.rejects(
      client.create('workflow', root, submitted.text, submitted.requestId, {
        images: submitted.images,
        settings: submitted.settings,
        pierMcp: 'read',
      }),
      { code: 'request_conflict' },
    );
    const fresh = service();
    assert.equal((await fresh.read(decodeURIComponent(id))).messages[0].text, submitted.text);
    await page.reload();
    await page
      .getByTestId('transcript')
      .getByText('Please inspect this screenshot.', { exact: true })
      .waitFor();
    assert.match(await page.getByTestId('composer-exec-trigger').innerText(), /完全访问/);
    await page.getByTestId('reply-input').fill('Continue the session');
    const followup = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/messages'),
    );
    await page.getByTestId('send').click();
    await followup;
    assert.deepEqual(followed, ['bypassPermissions']);
  },
);

test(
  'NewSession defaults to the active session runtime and remembers the last-used runtime',
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-default-agent-'));
    const now = new Date().toISOString();
    const codexAdapter: Adapter = {
      agent: 'codex',
      async list() {
        return [];
      },
      async lookup() {
        throw new Error('not_found');
      },
      async read() {
        throw new Error('not_found');
      },
      async create() {
        return { nativeId: 'codex-1' };
      },
      async send(id) {
        return { nativeId: id };
      },
    };
    const workflowSession: NativeSession = {
      nativeId: 'wf-active-1',
      title: 'Active Workflow Thread',
      cwd: root,
      updatedAt: now,
      activity: { state: 'idle' },
    };
    const workflowAdapter: Adapter = {
      agent: 'workflow',
      async list() {
        return [workflowSession];
      },
      async lookup(id) {
        if (id !== workflowSession.nativeId) throw new Error('not_found');
        return workflowSession;
      },
      async read(id) {
        assert.equal(id, workflowSession.nativeId);
        return {
          session: workflowSession,
          access: { mode: 'reply' },
          messages: [{ id: 'm1', role: 'user', text: 'hello' }],
        };
      },
      async create() {
        return { nativeId: 'wf-created-2' };
      },
      async send(id) {
        return { nativeId: id };
      },
    };
    const service = new PierService(
      [
        { adapter: codexAdapter, source: 'codex-src', label: 'Codex' },
        { adapter: workflowAdapter, source: 'wf-src', label: 'Workflow Runner' },
      ],
      ({ cwd }) => cwd === root,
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
    const page = await browser.newPage();
    await page.addInitScript(
      (token) => sessionStorage.setItem('ai-pier.token', token),
      journal.token,
    );
    await page.goto(baseUrl);
    // 1. Selecting a Workflow Runner session makes NewSession inherit Workflow Runner (not codex)
    await page.getByTestId('session-row').first().click();
    await page.getByRole('button', { name: '新建', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新建会话' });
    await dialog.getByTestId('new-session-exec-trigger').getByText('Workflow Runner').waitFor();
    await dialog.getByRole('button', { name: '关闭' }).click();

    // 2. With no session selected, NewSession falls back to the last-used runtime saved in localStorage
    await page.evaluate(() => localStorage.setItem('ai-pier.last-agent', 'workflow'));
    await page.goto(baseUrl);
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await page
      .getByRole('dialog', { name: '新建会话' })
      .getByTestId('new-session-exec-trigger')
      .getByText('Workflow Runner')
      .waitFor();
  },
);
