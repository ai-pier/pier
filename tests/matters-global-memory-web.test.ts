import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { openMobileSessionList } from './helpers/mobile-nav.ts';
import { pickPierSelectOption, readPierSelectValue } from './helpers/pier-select.ts';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

function createAdapter(cwd: string) {
  const sessions = new Map<string, NativeSession>();
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
      return s;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      return {
        session: s,
        messages: [{ id: 'm1', turnId: 't1', role: 'user', text: s.title, at: s.updatedAt }],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId, turnId: `turn-${randomUUID().slice(0, 6)}` };
    },
  };
  return {
    adapter,
    addSession(nativeId: string, title: string) {
      sessions.set(nativeId, {
        nativeId,
        title,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
    },
  };
}

test('global shared memory web UI: modal CRUD, coordinator sync badges, light/dark & 390px narrow screen with zero overflow', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-gm-web-'));
  const mock = createAdapter(stateDir);
  mock.addSession('coord-main', 'Release Coordinator');

  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    plugins: [createMattersPlugin({ coalesceMs: 30 })],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const listed = (await service.list()).sessions;
  const coordId = listed.find((s) => s.nativeId === 'coord-main')!.id;
  const matter = await matters.createMatter({ title: 'Platform Core' });
  await matters.assignSessionMatter(matter.id, {
    sessionId: coordId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await api.send(coordId, '初始化主控', randomUUID());

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const nativeDialogs: string[] = [];

  async function verifyQuadrant(
    name: string,
    viewport: { width: number; height: number },
    theme: 'light' | 'dark',
    createRule: boolean,
  ) {
    const context = await browser.newContext({ viewport, colorScheme: theme });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(`[${name}] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(`[${name}] ${err.message}`));
    page.on('dialog', (dialog) => {
      nativeDialogs.push(`[${name}] ${dialog.type()}: ${dialog.message()}`);
      void dialog.dismiss();
    });
    await page.addInitScript((mode) => {
      try {
        window.localStorage.setItem('ai-pier.theme', mode);
      } catch {
        // ignore
      }
    }, theme);

    await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
    await page.locator(`html[data-theme="${theme}"]`).waitFor({ timeout: 10_000 });
    if (viewport.width < 768) {
      await openMobileSessionList(page);
    }

    await page.getByTestId('sidebar-global-memory-btn').click();
    const modal = page.getByTestId('matter-global-memory-modal');
    await modal.waitFor({ timeout: 10_000 });

    if (createRule) {
      await page.getByTestId('matter-global-memory-add').click();
      assert.equal(
        await page.locator('select').count(),
        0,
        `[${name}] DOM must contain zero native <select> controls`,
      );
      const audienceTrigger = page.getByTestId('global-memory-input-audience');
      assert.equal(await audienceTrigger.getAttribute('role'), 'combobox');
      assert.equal(await readPierSelectValue(audienceTrigger), 'coordinators');

      // Exercise custom PierSelect switching: collaborators -> coordinators
      await pickPierSelectOption(page, audienceTrigger, 'collaborators');
      assert.equal(await readPierSelectValue(audienceTrigger), 'collaborators');
      await pickPierSelectOption(page, audienceTrigger, 'coordinators');
      assert.equal(await readPierSelectValue(audienceTrigger), 'coordinators');

      await page.getByTestId('global-memory-input-key').fill('mr-etiquette');
      await page.getByTestId('global-memory-input-title').fill('MR Review 规范');
      await page.getByTestId('global-memory-input-content').fill('IM 只发 1-2 句链接，细节写 MR。');
      await page.getByTestId('global-memory-submit').click();
      await page.getByTestId('global-memory-card-mr-etiquette').waitFor({ timeout: 10_000 });

      // Create a second rule targeting collaborators via PierSelect, then verify inline two-step Retire confirm
      await page.getByTestId('matter-global-memory-add').click();
      const audienceTrigger2 = page.getByTestId('global-memory-input-audience');
      await pickPierSelectOption(page, audienceTrigger2, 'collaborators');
      assert.equal(await readPierSelectValue(audienceTrigger2), 'collaborators');
      await page.getByTestId('global-memory-input-key').fill('temp-collab-rule');
      await page.getByTestId('global-memory-input-title').fill('临时协作规范');
      await page.getByTestId('global-memory-input-content').fill('全部协作会话均遵守。');
      await page.getByTestId('global-memory-submit').click();
      const collabCard = page.getByTestId('global-memory-card-temp-collab-rule');
      await collabCard.waitFor({ timeout: 10_000 });
      const collabCardText = (await collabCard.textContent()) ?? '';
      assert.ok(
        collabCardText.includes('全部协作会话') || collabCardText.includes('All collaborators'),
        `expected collaborators badge on card, got: ${collabCardText}`,
      );

      // Inline two-step confirm: click Retire -> cancel keeps card -> click Retire -> confirm removes card
      await page.getByTestId('global-memory-delete-temp-collab-rule').click();
      await page
        .getByTestId('global-memory-delete-confirm-row-temp-collab-rule')
        .waitFor({ state: 'visible', timeout: 5_000 });
      await page.getByTestId('global-memory-delete-cancel-temp-collab-rule').click();
      await page
        .getByTestId('global-memory-delete-confirm-row-temp-collab-rule')
        .waitFor({ state: 'detached', timeout: 5_000 });
      assert.equal(await collabCard.isVisible(), true, 'cancelling retire must keep card');

      await page.getByTestId('global-memory-delete-temp-collab-rule').click();
      await page.getByTestId('global-memory-delete-confirm-temp-collab-rule').click();
      await collabCard.waitFor({ state: 'detached', timeout: 10_000 });
    } else {
      await page.getByTestId('global-memory-card-mr-etiquette').waitFor({ timeout: 10_000 });
      // Also exercise mobile 390px dark bottom-sheet PierSelect for audience without overflow
      await page.getByTestId('matter-global-memory-add').click();
      assert.equal(
        await page.locator('select').count(),
        0,
        `[${name}] mobile DOM must contain zero native <select> controls`,
      );
      const mobileAudience = page.getByTestId('global-memory-input-audience');
      await pickPierSelectOption(page, mobileAudience, 'collaborators');
      assert.equal(await readPierSelectValue(mobileAudience), 'collaborators');
      await pickPierSelectOption(page, mobileAudience, 'coordinators');
      assert.equal(await readPierSelectValue(mobileAudience), 'coordinators');
    }

    // Check zero horizontal overflow on modal & viewport
    const overflow = await page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="matter-global-memory-modal"]');
      const rect = dialog?.getBoundingClientRect();
      return {
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        dialogOverflow: dialog ? dialog.scrollWidth - dialog.clientWidth : -1,
        outsideRight: rect ? rect.right - window.innerWidth : -1,
      };
    });
    assert.ok(
      overflow.docOverflow <= 1,
      `[${name}] doc horizontal overflow: ${overflow.docOverflow}`,
    );
    assert.ok(
      overflow.dialogOverflow <= 1,
      `[${name}] modal horizontal overflow: ${overflow.dialogOverflow}`,
    );
    assert.ok(
      overflow.outsideRight <= 1,
      `[${name}] modal clipped right: ${overflow.outsideRight}`,
    );

    // Switch to Sync Status tab and verify coordinator pending badge
    await page.getByTestId('matter-global-memory-tab-sync').click();
    const badge = await page.getByTestId(`global-memory-sync-badge-${coordId}`).textContent();
    assert.ok(
      badge?.includes('待下轮同步') || badge?.includes('Pending'),
      `unexpected badge: ${badge}`,
    );

    await page.getByTestId('matter-global-memory-close').click();
    await context.close();
  }

  await verifyQuadrant('desktop-light', { width: 1280, height: 800 }, 'light', true);
  await verifyQuadrant('mobile-dark', { width: 390, height: 844 }, 'dark', false);

  assert.deepEqual(nativeDialogs, []);
  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});
