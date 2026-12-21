import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { listPierSelectOptions, pickPierSelectOption } from './helpers/pier-select.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const SYSTEM_ERROR_REASON = 'Codex 原生会话报告运行错误。';

interface Fixture {
  browser: Awaited<ReturnType<typeof chromium.launch>>;
  base: string;
  token: string;
  okId: string;
  deadId: string;
  root: string;
}

async function createFixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'pier-readonly-recovery-'));
  const okNativeId = '11111111-1111-4111-8111-111111111111';
  const deadNativeId = '22222222-2222-4222-8222-222222222222';
  const sessions = new Map<string, NativeSession>();
  const seedSession = (nativeId: string, title: string): NativeSession => {
    const session: NativeSession = {
      nativeId,
      title,
      activity: { state: 'idle' },
      cwd: root,
      updatedAt: new Date().toISOString(),
    };
    sessions.set(nativeId, session);
    return session;
  };
  seedSession(okNativeId, '配额错误可恢复会话');
  seedSession(deadNativeId, '缺少事实不可恢复会话');
  const messages: Message[] = [
    { id: 'm1', role: 'user', text: '帮我继续这个任务', at: new Date().toISOString() },
    { id: 'm2', role: 'assistant', text: '好的，我来处理。', at: new Date().toISOString() },
  ];

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    forkRequiresPrompt: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const session = sessions.get(nativeId);
      if (!session) throw new Error('not_found');
      return session;
    },
    async read(nativeId) {
      const session = sessions.get(nativeId);
      if (!session) throw new Error('not_found');
      const recoverable = nativeId === okNativeId;
      return {
        session,
        messages,
        access: { mode: 'read-only', reason: SYSTEM_ERROR_REASON },
        canFork: recoverable,
      };
    },
    async observe() {
      return () => undefined;
    },
    async create(cwd, text) {
      const nativeId = 'codex-new-' + Math.random().toString(36).slice(2, 10);
      sessions.set(nativeId, {
        nativeId,
        title: text.slice(0, 20) || '新会话',
        activity: { state: 'idle' },
        cwd,
        updatedAt: new Date().toISOString(),
      });
      return { nativeId };
    },
    async fork(nativeId) {
      const forkedId = 'codex-fork-' + Math.random().toString(36).slice(2, 10);
      const source = sessions.get(nativeId);
      sessions.set(forkedId, {
        nativeId: forkedId,
        title: source?.title ?? 'Fork 会话',
        activity: { state: 'idle' },
        cwd: source?.cwd ?? root,
        updatedAt: new Date().toISOString(),
      });
      return { nativeId: forkedId };
    },
    async send(nativeId, text) {
      return { nativeId, text };
    },
  };

  const altAdapter: Adapter = {
    agent: 'alt-runtime',
    async list() {
      return [];
    },
    async lookup() {
      throw new Error('not_found');
    },
    async read() {
      throw new Error('not_found');
    },
    async create(cwd, text) {
      return { nativeId: 'alt-new-' + Math.random().toString(36).slice(2, 10) };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const providers = new ProviderStore(join(root, 'providers'), {});
  providers.upsert({
    id: 'proxy-recovery',
    label: '测试通道',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:9',
    agents: ['codex'],
  });

  const service = new PierService(
    [
      { adapter: codexAdapter, source: 'recovery' },
      { adapter: altAdapter, source: 'alt' },
    ],
    () => true,
  );
  const catalog = await service.list();
  const okId = catalog.sessions.find((s) => s.nativeId === okNativeId)!.id;
  const deadId = catalog.sessions.find((s) => s.nativeId === deadNativeId)!.id;

  const journal = new SendJournal(join(root, 'journal'));
  const server = buildServer({
    service,
    journal,
    providers,
    webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox'],
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  return { browser, base, token: journal.token, okId, deadId, root };
}

interface OpenOptions {
  width: number;
  height: number;
  theme: 'light' | 'dark';
  lang?: 'zh' | 'en';
  sessionId: string;
}

async function openRecoveryPage(
  env: Fixture,
  options: OpenOptions,
): Promise<{ page: Page; errors: string[] }> {
  const page = await env.browser.newPage({
    viewport: { width: options.width, height: options.height },
    locale: options.lang === 'en' ? 'en-US' : 'zh-CN',
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript((theme) => localStorage.setItem('ai-pier.theme', theme), options.theme);
  const langQuery = options.lang === 'en' ? '?lang=en' : '';
  await page.goto(
    `${env.base}/${langQuery}#token=${encodeURIComponent(env.token)}&session=${encodeURIComponent(options.sessionId)}`,
  );
  await page.locator('html[data-theme="' + options.theme + '"]').waitFor();
  return { page, errors };
}

async function assertNoHorizontalOverflow(page: Page, width: number) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.equal(overflow, 0, 'horizontal overflow px');
  const box = await page.getByTestId('read-only').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, right: rect.right };
  });
  assert.ok(
    box.left >= 0 && box.right <= width,
    `readonly box ${JSON.stringify(box)} beyond ${width}`,
  );
  const recovery = page.getByTestId('readonly-recovery-actions');
  if (await recovery.count()) {
    const recoveryBox = await recovery.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    });
    assert.ok(
      recoveryBox.left >= 0 && recoveryBox.right <= width,
      `recovery box ${JSON.stringify(recoveryBox)} beyond ${width}`,
    );
  }
}

test(
  'read-only recovery actions stay capable and overflow-free at 390/1440 in light/dark',
  { timeout: 180_000 },
  async (t) => {
    const env = await createFixture(t);
    const matrix: Array<{ width: number; height: number; theme: 'light' | 'dark' }> = [
      { width: PHONE.width, height: PHONE.height, theme: 'light' },
      { width: PHONE.width, height: PHONE.height, theme: 'dark' },
      { width: DESKTOP.width, height: DESKTOP.height, theme: 'light' },
      { width: DESKTOP.width, height: DESKTOP.height, theme: 'dark' },
    ];
    for (const view of matrix) {
      const { page, errors } = await openRecoveryPage(env, {
        ...view,
        sessionId: env.okId,
      });
      try {
        const readOnly = page.getByTestId('read-only');
        await readOnly.waitFor();
        assert.match((await readOnly.textContent()) ?? '', /仅可查看/);
        assert.equal((await readOnly.innerText()).split(SYSTEM_ERROR_REASON).length - 1, 1);

        const recovery = page.getByTestId('readonly-recovery-actions');
        await recovery.waitFor();
        await recovery.getByText('切换通道（Fork）').waitFor();
        await recovery.getByText('切换 Runtime').waitFor();

        const providerSelect = page.getByTestId('readonly-provider-select');
        await providerSelect.waitFor();
        assert.equal(
          (await listPierSelectOptions(page, providerSelect)).filter(
            (opt) => opt.value === 'proxy-recovery',
          ).length,
          1,
        );
        const runtimeSelect = page.getByTestId('readonly-runtime-select');
        await runtimeSelect.waitFor();
        assert.equal(
          (await listPierSelectOptions(page, runtimeSelect)).filter(
            (opt) => opt.value === 'alt-runtime',
          ).length,
          1,
        );

        await assertNoHorizontalOverflow(page, view.width);
        assert.deepEqual(errors, [], `page errors at ${view.width} ${view.theme}`);
      } finally {
        await page.close();
      }
    }

    const english = await openRecoveryPage(env, {
      width: PHONE.width,
      height: PHONE.height,
      theme: 'dark',
      lang: 'en',
      sessionId: env.okId,
    });
    try {
      const recovery = english.page.getByTestId('readonly-recovery-actions');
      await recovery.waitFor();
      await recovery.getByText('Switch channel (Fork)').waitFor();
      await recovery.getByText('Switch Runtime').waitFor();
      await assertNoHorizontalOverflow(english.page, PHONE.width);
      assert.deepEqual(english.errors, []);
    } finally {
      await english.page.close();
    }
  },
);

test(
  'read-only Fork dialog has no composer arm dead-end and Runtime switch seeds a new session',
  { timeout: 120_000 },
  async (t) => {
    const env = await createFixture(t);
    const { page, errors } = await openRecoveryPage(env, {
      width: DESKTOP.width,
      height: DESKTOP.height,
      theme: 'light',
      sessionId: env.okId,
    });
    try {
      await page.getByTestId('readonly-recovery-actions').waitFor();

      await pickPierSelectOption(
        page,
        page.getByTestId('readonly-provider-select'),
        'proxy-recovery',
      );
      const dialog = page.getByTestId('fork-provider-dialog');
      await dialog.waitFor();
      // Read-only mode hides the composer, so the "arm composer then send" path must not exist.
      assert.equal(await page.getByTestId('fork-arm-btn').count(), 0);
      const prompt = page.getByTestId('fork-prompt-input');
      await prompt.waitFor();
      const confirm = page.getByTestId('fork-confirm-btn');
      assert.equal(await confirm.isEnabled(), false);
      await prompt.fill('请在切换后的通道继续恢复任务');
      await confirm.waitFor({ state: 'visible' });
      assert.equal(await confirm.isEnabled(), true);
      await page.getByRole('button', { name: '取消' }).click();
      await dialog.waitFor({ state: 'detached' });

      await pickPierSelectOption(page, page.getByTestId('readonly-runtime-select'), 'alt-runtime');
      const home = page.getByTestId('home-composer');
      await home.waitFor();
      await home.getByTestId('home-env-summary').click();
      const envPanel = home.getByTestId('home-env-panel');
      await envPanel.waitFor({ state: 'visible' });
      assert.equal(await envPanel.getByTestId('new-session-cwd-input').inputValue(), env.root);
      await envPanel.getByRole('button', { name: '关闭', exact: true }).click();
      await envPanel.waitFor({ state: 'hidden' });
      await page.getByTestId('new-session-exec-trigger').click();
      const runtimeOption = page.getByTestId('exec-runtime-alt-runtime');
      await runtimeOption.waitFor();
      assert.equal(await runtimeOption.getAttribute('aria-checked'), 'true');
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  },
);

test(
  'canFork false keeps the read-only notice but hides every recovery action',
  { timeout: 90_000 },
  async (t) => {
    const env = await createFixture(t);
    const { page, errors } = await openRecoveryPage(env, {
      width: PHONE.width,
      height: PHONE.height,
      theme: 'light',
      sessionId: env.deadId,
    });
    try {
      const readOnly = page.getByTestId('read-only');
      await readOnly.waitFor();
      assert.match((await readOnly.textContent()) ?? '', /仅可查看/);
      assert.equal(await page.getByTestId('readonly-recovery-actions').count(), 0);
      assert.equal(await page.getByTestId('readonly-provider-select').count(), 0);
      assert.equal(await page.getByTestId('readonly-runtime-select').count(), 0);
      assert.equal(await page.getByTestId('reply-input').count(), 0);
      await assertNoHorizontalOverflow(page, PHONE.width);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  },
);
