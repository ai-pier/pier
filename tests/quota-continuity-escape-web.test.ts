import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession, ReplySettings } from '../packages/core/src/index.ts';
import type { PierPlugin, SessionCreatedInfo } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

interface Fixture {
  browser: Awaited<ReturnType<typeof chromium.launch>>;
  base: string;
  token: string;
  failedSessionId: string;
  forkCalls: Array<{ nativeId: string; text?: string; settings?: ReplySettings }>;
  createCalls: Array<{ agent: string; cwd: string; text: string; settings?: ReplySettings }>;
  createdLineage: SessionCreatedInfo[];
}

async function createFixture(
  t: TestContext,
  options: { withCustomEscapePlugin?: boolean } = {},
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'pier-quota-escape-web-'));
  const failedNativeId = '11111111-1111-4111-8111-111111111111';
  const sessions = new Map<string, NativeSession>();
  const claudeSessions = new Map<string, NativeSession>();
  const forkCalls: Fixture['forkCalls'] = [];
  const createCalls: Fixture['createCalls'] = [];
  const createdLineage: SessionCreatedInfo[] = [];

  sessions.set(failedNativeId, {
    nativeId: failedNativeId,
    title: '配额耗尽开发任务',
    activity: { state: 'failed' },
    cwd: root,
    updatedAt: '2026-12-22T10:00:00.000Z',
  });

  const failedMessages: Message[] = [
    {
      id: 'm1',
      turnId: 'turn-1',
      role: 'user',
      text: '请补齐失败恢复模块的集成测试',
      at: '2026-12-22T09:59:00.000Z',
    },
    {
      id: 'm2',
      turnId: 'turn-1',
      role: 'system',
      nativeType: 'turn/failed',
      text: '本轮执行失败',
      at: '2026-12-22T10:00:00.000Z',
      presentation: {
        kind: 'notice',
        title: '本轮执行失败',
        status: 'failed',
        detail: {
          code: 'usage_limit_exceeded',
          message:
            'You’ve hit your usage limit. Upgrade to Pro or try again at Dec 27th, 2026 11:47 AM.',
        },
      },
    },
  ];

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new Error('not_found');
      return s;
    },
    async read(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new Error('not_found');
      const isFailed = nativeId === failedNativeId;
      return {
        session: s,
        messages: isFailed
          ? failedMessages
          : [{ id: 'fork-m1', role: 'user', text: '续发任务', at: s.updatedAt }],
        turns: isFailed
          ? [{ id: 'turn-1', status: 'failed' }]
          : [{ id: 't-ok', status: 'completed' }],
        access: { mode: 'reply' },
        canFork: true,
      };
    },
    async createModels() {
      return {
        models: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', isDefault: true, efforts: [] }],
      };
    },
    async observe() {
      return () => undefined;
    },
    async create(cwd, text, _images, settings) {
      createCalls.push({ agent: 'codex', cwd, text, settings });
      const nativeId = 'codex-new-' + Math.random().toString(36).slice(2, 10);
      sessions.set(nativeId, {
        nativeId,
        title: 'Codex 新会话',
        activity: { state: 'idle' },
        cwd,
        updatedAt: new Date().toISOString(),
      });
      return { nativeId };
    },
    async fork(nativeId, opts) {
      forkCalls.push({ nativeId, text: opts.text, settings: opts.settings });
      const forkedId = 'codex-fork-' + Math.random().toString(36).slice(2, 10);
      sessions.set(forkedId, {
        nativeId: forkedId,
        title: 'Fork 备用通道会话',
        activity: { state: 'idle' },
        cwd: root,
        updatedAt: new Date().toISOString(),
      });
      return { nativeId: forkedId };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const claudeAdapter: Adapter = {
    agent: 'claude',
    async list() {
      return [...claudeSessions.values()];
    },
    async lookup(nativeId) {
      const s = claudeSessions.get(nativeId);
      if (!s) throw new Error('not_found');
      return s;
    },
    async read(nativeId) {
      const s = claudeSessions.get(nativeId);
      if (!s) throw new Error('not_found');
      return {
        session: s,
        messages: [{ id: 'c1', role: 'user', text: '已接续', at: s.updatedAt }],
        turns: [{ id: 'ct1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async createModels() {
      return {
        models: [
          { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true, efforts: [] },
        ],
      };
    },
    async create(cwd, text, _images, settings) {
      createCalls.push({ agent: 'claude', cwd, text, settings });
      const nativeId = 'claude-cont-' + Math.random().toString(36).slice(2, 10);
      claudeSessions.set(nativeId, {
        nativeId,
        title: 'Claude 接续会话',
        activity: { state: 'idle' },
        cwd,
        updatedAt: new Date().toISOString(),
      });
      return { nativeId };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const plugins: PierPlugin[] = [
    {
      protocolVersion: 1,
      id: 'lineage-recorder',
      name: 'Lineage Recorder',
      server(host) {
        host.onSessionCreated((info) => {
          createdLineage.push(info);
        });
      },
    },
  ];

  if (options.withCustomEscapePlugin) {
    const entryFile = join(root, 'custom-escape-plugin.mjs');
    await writeFile(
      entryFile,
      `
export function register(host) {
  host.registerSlot('session-escape-actions', (node, ctx) => {
    ctx.setSuppressDefaultContinuation?.(true);
    const wrap = document.createElement('div');
    wrap.style.display = 'inline-flex';
    wrap.style.gap = '6px';
    const customBtn = document.createElement('button');
    customBtn.type = 'button';
    customBtn.dataset.testid = 'plugin-custom-escape-btn';
    customBtn.textContent = 'Plugin Escape:' + (ctx.lastFailure?.kind || 'none') + ':' + (ctx.lastFailedUserText || '');
    const fallbackBtn = document.createElement('button');
    fallbackBtn.type = 'button';
    fallbackBtn.dataset.testid = 'plugin-open-default-continue';
    fallbackBtn.textContent = 'Open Default Continue';
    fallbackBtn.addEventListener('click', () => ctx.openDefaultContinueModal());
    wrap.append(customBtn, fallbackBtn);
    node.append(wrap);
    return {
      update(next) {
        next.setSuppressDefaultContinuation?.(true);
        customBtn.textContent = 'Plugin Escape:' + (next.lastFailure?.kind || 'none') + ':' + (next.lastFailedUserText || '');
      },
      dispose() {
        wrap.remove();
      },
    };
  });
}
`,
      'utf8',
    );
    plugins.push({
      protocolVersion: 1,
      id: 'custom-escape-slot',
      name: 'Custom Escape Slot',
      web: { entryFile },
    });
  }

  const providers = new ProviderStore(join(root, 'providers'), {});
  providers.upsert({
    id: 'backup-proxy',
    label: 'Backup Proxy',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:9',
    defaultModel: 'gpt-5.3-codex',
    agents: ['codex'],
  });

  const service = new PierService(
    [
      { adapter: codexAdapter, source: 'codex-src' },
      { adapter: claudeAdapter, source: 'claude-src' },
    ],
    () => true,
  );
  const failedSessionId = (await service.list()).sessions[0]!.id;
  const journal = new SendJournal(join(root, 'journal'));
  const server = buildServer({
    service,
    journal,
    providers,
    plugins,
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
  return {
    browser,
    base,
    token: journal.token,
    failedSessionId,
    forkCalls,
    createCalls,
    createdLineage,
  };
}

async function openSessionPage(
  env: Fixture,
  opts: { width: number; height: number; theme: 'light' | 'dark' },
): Promise<{ page: Page; errors: string[] }> {
  const page = await env.browser.newPage({
    viewport: { width: opts.width, height: opts.height },
    locale: 'zh-CN',
  });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.addInitScript((theme) => localStorage.setItem('ai-pier.theme', theme), opts.theme);
  await page.goto(
    `${env.base}/#token=${encodeURIComponent(env.token)}&session=${encodeURIComponent(env.failedSessionId)}`,
  );
  await page.locator(`html[data-theme="${opts.theme}"]`).waitFor();
  return { page, errors };
}

test(
  'quota exhaustion escape strip supports structured reset time, 1-click backup fork, and Continue-in-New-Chat modal in light/dark/mobile',
  { timeout: 180_000 },
  async (t) => {
    const env = await createFixture(t);

    // 1) Verify light, dark, and 390x844 mobile layouts & custom dialog without <select> or horizontal overflow.
    const views: Array<{ width: number; height: number; theme: 'light' | 'dark' }> = [
      { width: DESKTOP.width, height: DESKTOP.height, theme: 'light' },
      { width: DESKTOP.width, height: DESKTOP.height, theme: 'dark' },
      { width: PHONE.width, height: PHONE.height, theme: 'dark' },
      { width: PHONE.width, height: PHONE.height, theme: 'light' },
    ];
    for (const view of views) {
      const { page, errors } = await openSessionPage(env, view);
      const summary = page.getByTestId('composer-escape-failure-summary');
      await summary.waitFor();
      const summaryText = await summary.textContent();
      assert.match(summaryText ?? '', /额度已耗尽.*12\/27 11:47/);

      const quickForkBtn = page.getByTestId('composer-escape-quick-fork-backup');
      await quickForkBtn.waitFor();
      assert.match((await quickForkBtn.textContent()) ?? '', /切到 Backup Proxy 并续发/);

      const continueBtn = page.getByTestId('composer-escape-continue-new-chat');
      await continueBtn.click();
      const dialog = page.getByTestId('continue-session-dialog');
      await dialog.waitFor();

      // Strictly zero native <select> or <datalist> elements inside our custom dialog.
      assert.equal(await dialog.locator('select, datalist').count(), 0);

      // Exhausted codex/native is visibly marked exhausted; healthy alternative is auto-selected.
      const exhaustedCard = dialog.getByTestId('continue-channel-codex-native');
      await exhaustedCard.waitFor();
      assert.match((await exhaustedCard.textContent()) ?? '', /额度已耗尽/);
      const claudeCard = dialog.getByTestId('continue-channel-claude-native');
      await claudeCard.waitFor();
      assert.equal(await claudeCard.getAttribute('aria-checked'), 'true');

      // Checkbox is pre-checked with the last failed user instruction.
      const checkbox = dialog.getByTestId('continue-include-instruction');
      assert.equal(await checkbox.isChecked(), true);
      const textarea = dialog.getByTestId('continue-instruction-input');
      assert.equal(await textarea.inputValue(), '请补齐失败恢复模块的集成测试');

      // Zero horizontal overflow at both desktop and 390x844 mobile viewports.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.equal(
        overflow,
        0,
        `horizontal overflow at ${view.width}x${view.height} ${view.theme}`,
      );
      const dialogRect = await dialog.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right };
      });
      assert.ok(
        dialogRect.left >= 0 && dialogRect.right <= view.width,
        `dialog rect ${JSON.stringify(dialogRect)} exceeds ${view.width}`,
      );
      assert.deepEqual(errors, []);
      await page.close();
    }

    // 2) Verify 1-click same-runtime backup provider fork & continue.
    {
      const { page, errors } = await openSessionPage(env, {
        width: DESKTOP.width,
        height: DESKTOP.height,
        theme: 'light',
      });
      const quickForkBtn = page.getByTestId('composer-escape-quick-fork-backup');
      await quickForkBtn.waitFor();
      await quickForkBtn.click();
      await page.waitForFunction(
        (oldId) =>
          window.location.hash.includes('session=') && !window.location.hash.includes(oldId),
        env.failedSessionId,
      );
      assert.equal(env.forkCalls.length, 1);
      assert.equal(env.forkCalls[0]!.settings?.provider, 'backup-proxy');
      assert.equal(env.forkCalls[0]!.text, '请补齐失败恢复模块的集成测试');
      assert.deepEqual(errors, []);
      await page.close();
    }

    // 3) Verify cross-runtime Continue in New Chat creates switch-runtime session with @mention and navigates.
    {
      const { page, errors } = await openSessionPage(env, {
        width: PHONE.width,
        height: PHONE.height,
        theme: 'dark',
      });
      await page.getByTestId('composer-escape-continue-new-chat').click();
      const dialog = page.getByTestId('continue-session-dialog');
      await dialog.waitFor();
      await dialog.getByTestId('continue-confirm-btn').click();
      await page.waitForFunction(
        (oldId) =>
          window.location.hash.includes('session=') && !window.location.hash.includes(oldId),
        env.failedSessionId,
      );
      assert.equal(env.createCalls.length, 1);
      assert.equal(env.createCalls[0]!.agent, 'claude');
      assert.match(env.createCalls[0]!.text, /@配额耗尽开发任务/);
      assert.match(env.createCalls[0]!.text, /<pier-mentions>/);
      assert.ok(env.createCalls[0]!.text.includes(`id=${env.failedSessionId}`));
      assert.match(env.createCalls[0]!.text, /请补齐失败恢复模块的集成测试/);
      const lineage = env.createdLineage.find((item) => item.lineageKind === 'switch-runtime');
      assert.ok(lineage, 'expected switch-runtime lineage event');
      assert.equal(lineage.sourceSessionId, env.failedSessionId);
      assert.deepEqual(errors, []);
      await page.close();
    }
  },
);

test(
  'generic session-escape-actions plugin slot receives read-only failure context and can replace or delegate to default continuation',
  { timeout: 120_000 },
  async (t) => {
    const env = await createFixture(t, { withCustomEscapePlugin: true });
    const { page, errors } = await openSessionPage(env, {
      width: DESKTOP.width,
      height: DESKTOP.height,
      theme: 'light',
    });
    const customBtn = page.getByTestId('plugin-custom-escape-btn');
    await customBtn.waitFor();
    assert.equal(
      await customBtn.textContent(),
      'Plugin Escape:quota_exhausted:请补齐失败恢复模块的集成测试',
    );
    // Plugin suppressed default continuation buttons while keeping fallback modal invokable.
    assert.equal(await page.getByTestId('composer-escape-continue-new-chat').count(), 0);
    await page.getByTestId('plugin-open-default-continue').click();
    await page.getByTestId('continue-session-dialog').waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  },
);
