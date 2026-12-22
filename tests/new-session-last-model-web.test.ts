import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import type {
  Adapter,
  NativeSession,
  ReplyModels,
  ReplySettings,
} from '../packages/core/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';

const agyCatalog: ReplyModels = {
  controls: { model: true, effort: true },
  current: { model: 'gemini-4-neon', effort: 'high' },
  models: [
    {
      id: 'gemini-4-neon',
      name: 'Gemini Neon',
      defaultEffort: 'high',
      efforts: [
        { id: 'low', description: '' },
        { id: 'medium', description: '' },
        { id: 'high', description: '' },
        { id: 'xhigh', description: '' },
      ],
    },
    {
      id: 'gemini-helium',
      name: 'Gemini Helium',
      defaultEffort: 'high',
      efforts: [
        { id: 'low', description: '' },
        { id: 'high', description: '' },
        { id: 'xhigh', description: '' },
      ],
    },
  ],
};

const codexCatalog: ReplyModels = {
  controls: { model: true, effort: true },
  current: { model: 'gpt-5.4', effort: 'medium' },
  models: [
    {
      id: 'gpt-5.4',
      name: 'GPT-5.4',
      defaultEffort: 'medium',
      efforts: [
        { id: 'medium', description: '' },
        { id: 'high', description: '' },
      ],
    },
  ],
};

function makeAdapter(
  agent: string,
  catalog: ReplyModels,
  cwd: string,
  created: { agent: string; settings?: ReplySettings }[],
): Adapter {
  const sessions = new Map<string, NativeSession>();
  const selections = new Map<string, ReplySettings>();
  return {
    agent,
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      return sessions.get(id)!;
    },
    async read(id) {
      return {
        session: sessions.get(id)!,
        messages: [],
        canConfigureReply: true,
        replySelection: selections.get(id),
        access: { mode: 'reply' },
      };
    },
    async create(_cwd, text, _images, settings, options) {
      const id = options?.requestId ?? randomUUID();
      sessions.set(id, {
        nativeId: id,
        title: text,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      if (settings) selections.set(id, settings);
      created.push({ agent, settings });
      return { nativeId: id };
    },
    async send(id, _text, _images, settings) {
      if (settings) selections.set(id, settings);
      return { nativeId: id };
    },
    async createModels() {
      return catalog;
    },
    async replyModels(id) {
      return { ...catalog, current: selections.get(id) ?? catalog.current };
    },
    async permissionModes() {
      return [{ id: 'default', label: '默认', description: '', isDefault: true }];
    },
  };
}

async function openCompose(page: Page, base: string, cwd: string) {
  await page.goto(base + '/#compose=1');
  const home = page.getByTestId('home-composer');
  await page.waitForFunction(() => {
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid=new-session-exec-trigger]',
    );
    return trigger && !trigger.disabled;
  });
  await home.getByTestId('home-env-summary').click();
  const envPanel = home.getByTestId('home-env-panel');
  await envPanel.waitFor({ state: 'visible' });
  const directory = envPanel.getByLabel('本机工作目录');
  await directory.fill(cwd);
  await directory.press('Escape');
  await envPanel.getByRole('button', { name: '关闭', exact: true }).click();
  await envPanel.waitFor({ state: 'hidden' });
  return home;
}

test(
  'NewSession remembers and reuses last model and reasoning effort per runtime, and clears on reset',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-last-model-web-'));
    const created: { agent: string; settings?: ReplySettings }[] = [];
    const agyAdapter = makeAdapter('agy', agyCatalog, root, created);
    const codexAdapter = makeAdapter('codex', codexCatalog, root, created);
    const service = new PierService(
      [
        { adapter: agyAdapter, source: 'agy-fixture' },
        { adapter: codexAdapter, source: 'codex-fixture' },
      ],
      () => true,
    );
    const journal = new SendJournal(join(root, 'state'));
    const app = buildServer({ service, journal, webRoot: resolve('apps/web/dist') });
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await app.close();
      await rm(root, { recursive: true, force: true });
    });

    const context = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    await context.addInitScript(
      ({ token }) => {
        sessionStorage.setItem('ai-pier.token', token);
        localStorage.setItem('ai-pier.theme', 'light');
      },
      { token: journal.token },
    );
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    t.after(() => context.close());

    // 1. Select Gemini Helium + 很高 on Agy CLI and create a session.
    let home = await openCompose(page, base, root);
    const trigger = home.getByTestId('new-session-exec-trigger');
    await trigger.click();
    const panel = page.getByTestId('execution-panel');
    await panel.getByRole('button', { name: 'Gemini Helium', exact: true }).click();
    await panel.getByRole('button', { name: '很高', exact: true }).click();
    await panel.getByRole('button', { name: '完成配置' }).click();
    await home.locator('.cm-content').fill('First session');
    await home.getByTestId('home-send').click();
    await page.waitForURL(/session=/);

    assert.equal(created.length, 1);
    assert.equal(created[0].agent, 'agy');
    assert.equal(created[0].settings?.model, 'gemini-helium');
    assert.equal(created[0].settings?.effort, 'xhigh');

    // 2. Return to NewSession: Gemini Helium + 很高 is automatically restored.
    home = await openCompose(page, base, root);
    await page.waitForFunction(() => {
      const text =
        document.querySelector('[data-testid=new-session-exec-trigger]')?.textContent ?? '';
      return text.includes('Gemini Helium') && text.includes('很高');
    });

    // Switch to Codex and back to Agy CLI: runtimes remain isolated and Agy keeps its memory.
    await home.getByTestId('new-session-exec-trigger').click();
    await panel.getByTestId('exec-runtime-codex').click();
    await page.waitForFunction(() => {
      const text =
        document.querySelector('[data-testid=new-session-exec-trigger]')?.textContent ?? '';
      return !text.includes('Gemini Helium');
    });
    await panel.getByTestId('exec-runtime-agy').click();
    await page.waitForFunction(() => {
      const text =
        document.querySelector('[data-testid=new-session-exec-trigger]')?.textContent ?? '';
      return text.includes('Gemini Helium') && text.includes('很高');
    });
    await panel.getByRole('button', { name: '完成配置' }).click();

    // Send second session without touching model/effort again.
    await home.locator('.cm-content').fill('Second session');
    await home.getByTestId('home-send').click();
    await page.waitForURL(/session=/);

    assert.equal(created.length, 2);
    assert.equal(created[1].agent, 'agy');
    assert.equal(created[1].settings?.model, 'gemini-helium');
    assert.equal(created[1].settings?.effort, 'xhigh');

    // 3. Reset back to native defaults clears persisted memory.
    home = await openCompose(page, base, root);
    await home.getByTestId('new-session-exec-trigger').click();
    await panel.getByRole('button', { name: '恢复沿用原生设置' }).click();
    await panel.getByRole('button', { name: '完成配置' }).click();
    const persistedAfterReset = await page.evaluate(() =>
      localStorage.getItem('ai-pier.last-model.agy'),
    );
    assert.equal(persistedAfterReset, null);

    await home.locator('.cm-content').fill('Third session');
    await home.getByTestId('home-send').click();
    await page.waitForURL(/session=/);

    assert.equal(created.length, 3);
    assert.equal(created[2].settings?.model, undefined);
    assert.equal(created[2].settings?.effort, undefined);

    // 4. Stale/retired native model in localStorage is automatically stripped once catalog loads.
    await page.evaluate(() => {
      localStorage.setItem(
        'ai-pier.last-model.agy',
        JSON.stringify({ model: 'gemini-retired', effort: 'xhigh' }),
      );
    });
    home = await openCompose(page, base, root);
    await home.getByTestId('new-session-exec-trigger').click();
    await page.waitForFunction(() => {
      const raw = localStorage.getItem('ai-pier.last-model.agy');
      if (!raw) return false;
      const parsed = JSON.parse(raw) as { model?: string; effort?: string };
      return parsed.model === undefined && parsed.effort === 'xhigh';
    });
  },
);
