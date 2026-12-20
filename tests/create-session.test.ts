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
import { openMobileCompose } from './helpers/mobile-nav.ts';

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
    const home = page.getByTestId('home-composer');
    await home.waitFor();
    await home.getByLabel('本机工作目录').fill(root);
    await home.getByTestId('new-session-exec-trigger').click();
    const execPanel = page.getByTestId('execution-panel');
    await execPanel.getByTestId('exec-runtime-workflow').click();
    page.once('dialog', (confirmation) => confirmation.accept());
    await execPanel.getByRole('menuitemradio', { name: /完全访问/ }).click();
    await execPanel.getByRole('button', { name: 'Fixture Model' }).click();
    await execPanel.getByRole('button', { name: '高', exact: true }).click();
    await page.keyboard.press('Escape');
    const mcp = home.getByRole('switch', { name: /接入跨设备会话/ });
    await mcp.waitFor();
    assert.equal(await mcp.getAttribute('aria-checked'), 'false');
    await mcp.click();
    assert.equal(await mcp.getAttribute('aria-checked'), 'true');
    await home.getByLabel('首条消息').fill('Please inspect this screenshot.');
    await home.locator('input[type=file]').setInputFiles({
      name: 'screen.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGMQa3KGIwbiOABhUw2xXNfuuQAAAABJRU5ErkJggg==',
        'base64',
      ),
    });
    await home.getByText('screen.png').waitFor();
    const requestPromise = page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().endsWith('/api/sessions'),
    );
    await home.getByRole('button', { name: '创建并发送' }).click();
    const request = await requestPromise;
    const submitted = request.postDataJSON();
    await home.waitFor({ state: 'detached' });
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
    await page.getByTestId('sidebar-new-chat').click();
    const home = page.getByTestId('home-composer');
    await home.getByTestId('new-session-exec-trigger').getByText('Workflow Runner').waitFor();

    // 2. With no session selected, NewSession falls back to the last-used runtime saved in localStorage
    await page.evaluate(() => localStorage.setItem('ai-pier.last-agent', 'workflow'));
    await page.goto(baseUrl);
    await page
      .getByTestId('home-composer')
      .getByTestId('new-session-exec-trigger')
      .getByText('Workflow Runner')
      .waitFor();
  },
);

test(
  'NewSession inherits active session permission mode across runtimes without confirm and remembers last permission when idle',
  { timeout: 45_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-perm-inherit-'));
    const now = new Date().toISOString();
    const createdPayloads: Array<{ agent: string; permissionMode?: string }> = [];
    const codexSession: NativeSession = {
      nativeId: 'codex-full-1',
      title: 'Codex Full Session',
      cwd: root,
      updatedAt: now,
      activity: { state: 'idle' },
    };
    const codexAdapter: Adapter = {
      agent: 'codex',
      async permissionModes() {
        return [
          { id: 'ask-user', label: '请求批准', description: 'ask' },
          { id: 'auto-review', label: '帮我批准', description: 'auto' },
          { id: 'full-access', label: '完全访问', description: 'full', requiresConfirmation: true },
        ];
      },
      async list() {
        return [codexSession];
      },
      async lookup(id) {
        if (id !== codexSession.nativeId) throw new Error('not_found');
        return codexSession;
      },
      async read(id) {
        assert.equal(id, codexSession.nativeId);
        return {
          session: codexSession,
          access: { mode: 'reply' },
          replySelection: { permissionMode: 'full-access' },
          messages: [{ id: 'm1', role: 'user', text: 'already full-access' }],
        };
      },
      async create(_cwd, _text, _images, settings) {
        createdPayloads.push({ agent: 'codex', permissionMode: settings?.permissionMode });
        return { nativeId: 'codex-new-' + createdPayloads.length };
      },
      async send(id) {
        return { nativeId: id };
      },
    };
    const claudeAdapter: Adapter = {
      agent: 'claude',
      async permissionModes() {
        return [
          { id: 'dontAsk', label: '自动拒绝', description: 'deny' },
          { id: 'acceptEdits', label: '自动接受编辑', description: 'auto' },
          { id: 'plan', label: '计划模式', description: 'plan' },
          {
            id: 'bypassPermissions',
            label: '完全访问',
            description: 'full',
            requiresConfirmation: true,
          },
        ];
      },
      async list() {
        return [];
      },
      async lookup() {
        throw new Error('not_found');
      },
      async read() {
        throw new Error('not_found');
      },
      async create(_cwd, _text, _images, settings) {
        createdPayloads.push({ agent: 'claude', permissionMode: settings?.permissionMode });
        return { nativeId: 'claude-new-' + createdPayloads.length };
      },
      async send(id) {
        return { nativeId: id };
      },
    };
    const desktopAdapter: Adapter = {
      agent: 'agy-app',
      async permissionModes() {
        return [];
      },
      async list() {
        return [];
      },
      async lookup() {
        throw new Error('not_found');
      },
      async read() {
        throw new Error('not_found');
      },
      async create(_cwd, _text, _images, settings) {
        createdPayloads.push({ agent: 'agy-app', permissionMode: settings?.permissionMode });
        return { nativeId: 'desktop-new-' + createdPayloads.length };
      },
      async send(id) {
        return { nativeId: id };
      },
    };

    const service = new PierService(
      [
        { adapter: codexAdapter, source: 'codex-src', label: 'Codex' },
        { adapter: claudeAdapter, source: 'claude-src', label: 'Claude Code' },
        { adapter: desktopAdapter, source: 'desktop-src', label: 'Agy App' },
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
    let unexpectedConfirm = false;
    page.on('dialog', (d) => {
      unexpectedConfirm = true;
      void d.dismiss();
    });
    await page.addInitScript(
      (token) => sessionStorage.setItem('ai-pier.token', token),
      journal.token,
    );
    await page.goto(baseUrl);
    await page.getByTestId('session-row').first().click();
    await page.getByTestId('transcript').getByText('already full-access').waitFor();

    // 1. Clicking "+ 新对话" from a full-access Codex session defaults to full-access without confirm()
    await page.getByTestId('sidebar-new-chat').click();
    const home = page.getByTestId('home-composer');
    await home.getByTestId('new-session-exec-trigger').getByText('完全访问').waitFor();
    assert.equal(unexpectedConfirm, false, 'inherited full-access must not trigger confirm()');

    // 2. Switching to Claude symmetrically maps full-access -> bypassPermissions without confirm()
    await home.getByTestId('new-session-exec-trigger').click();
    const execPanel = page.getByTestId('execution-panel');
    await execPanel.getByTestId('exec-runtime-claude').click();
    await page.keyboard.press('Escape');
    await home.getByTestId('new-session-exec-trigger').getByText('Claude Code').waitFor();
    await home.getByTestId('new-session-exec-trigger').getByText('完全访问').waitFor();
    assert.equal(
      unexpectedConfirm,
      false,
      'cross-runtime mapped bypassPermissions must not confirm',
    );

    await home.getByLabel('首条消息').fill('Launch Claude with symmetric permission');
    const claudeReq = page.waitForRequest(
      (req) => req.method() === 'POST' && req.url().endsWith('/api/sessions'),
    );
    await home.getByRole('button', { name: '创建并发送' }).click();
    const submittedClaude = (await claudeReq).postDataJSON();
    assert.equal(submittedClaude.agent, 'claude');
    assert.equal(submittedClaude.settings?.permissionMode, 'bypassPermissions');
    await home.waitFor({ state: 'detached' });

    // 3. Switching to agy-app (permissionModes: []) omits permissionMode and succeeds without 409
    await page.getByTestId('sidebar-new-chat').click();
    await home.getByTestId('new-session-exec-trigger').click();
    await page.getByTestId('execution-panel').getByTestId('exec-runtime-agy-app').click();
    await page.keyboard.press('Escape');
    await home.getByLabel('首条消息').fill('Launch desktop without permissionMode');
    const desktopReq = page.waitForRequest(
      (req) => req.method() === 'POST' && req.url().endsWith('/api/sessions'),
    );
    await home.getByRole('button', { name: '创建并发送' }).click();
    const submittedDesktop = (await desktopReq).postDataJSON();
    assert.equal(submittedDesktop.agent, 'agy-app');
    assert.equal(submittedDesktop.settings?.permissionMode, undefined);
    await home.waitFor({ state: 'detached' });

    // 4. With no active session detail, Home Composer restores localStorage['ai-pier.last-permission.<agent>']
    const freshPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await freshPage.addInitScript((token) => {
      sessionStorage.setItem('ai-pier.token', token);
      localStorage.setItem('ai-pier.last-agent', 'codex');
      localStorage.setItem('ai-pier.last-permission.codex', 'auto-review');
    }, journal.token);
    await freshPage.goto(baseUrl);
    await openMobileCompose(freshPage);
    const freshHome = freshPage.getByTestId('home-composer');
    await freshHome.waitFor();
    await freshPage.waitForFunction(() =>
      document
        .querySelector('[data-testid="new-session-exec-trigger"]')
        ?.textContent?.includes('帮我批准'),
    );
    await freshHome.getByLabel('首条消息').fill('Use remembered codex permission');
    const rememberedReq = freshPage.waitForRequest(
      (req) => req.method() === 'POST' && req.url().endsWith('/api/sessions'),
    );
    await freshHome.getByRole('button', { name: '创建并发送' }).click();
    const submittedRemembered = (await rememberedReq).postDataJSON();
    assert.equal(submittedRemembered.agent, 'codex');
    assert.equal(submittedRemembered.settings?.permissionMode, 'auto-review');
    await freshPage.close();
  },
);

test('create-models supports omitting cwd with roots fallback while still enforcing explicit cwd policy', async (t) => {
  const { mkdirSync } = await import('node:fs');
  const { realpath } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-create-models-')));
  const allowedDir = join(root, 'allowed');
  const outsideDir = join(root, 'outside');
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const seenCwds: string[] = [];
  const adapter: Adapter = {
    agent: 'codex',
    async createModels(cwd) {
      seenCwds.push(cwd);
      return {
        controls: { model: true, effort: true },
        models: [
          {
            id: 'gpt-5-codex',
            name: 'GPT-5 Codex',
            efforts: [
              { id: 'medium', description: '' },
              { id: 'high', description: '' },
            ],
            defaultEffort: 'medium',
          },
        ],
      };
    },
    async create() {
      return { nativeId: randomUUID() };
    },
    async list() {
      return [];
    },
    async lookup() {
      throw new Error('not found');
    },
    async read() {
      throw new Error('not found');
    },
    async send() {
      return { nativeId: 'x' };
    },
  };

  const service = new PierService(
    [{ adapter, source: 'codex-roots-fixture' }],
    ({ cwd }) => cwd === allowedDir,
    { roots: [allowedDir] },
  );
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({ service, journal });
  t.after(() => app.close());

  const auth = { authorization: `Bearer ${journal.token}` };
  // 1. Omitting cwd resolves to the first visible configured root
  const ok = await app.inject({
    method: 'GET',
    url: '/api/sources/codex/create-models',
    headers: auth,
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().models[0].id, 'gpt-5-codex');
  assert.deepEqual(seenCwds, [allowedDir]);

  // 2. Explicit empty cwd query string is rejected
  const empty = await app.inject({
    method: 'GET',
    url: '/api/sources/codex/create-models?cwd=',
    headers: auth,
  });
  assert.equal(empty.statusCode, 400);

  // 3. Explicit out-of-scope cwd is still rejected
  const outside = await app.inject({
    method: 'GET',
    url: '/api/sources/codex/create-models?cwd=' + encodeURIComponent(outsideDir),
    headers: auth,
  });
  assert.equal(outside.statusCode, 404);

  // 4. SDK createModels works without cwd and preserves explicit empty-string rejection
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const viaSdk = await client.createModels('codex');
  assert.equal(viaSdk.models[0].id, 'gpt-5-codex');
  await assert.rejects(
    () => client.createModels('codex', ''),
    (err: unknown) =>
      typeof err === 'object' && err !== null && (err as { status?: number }).status === 400,
  );
});
