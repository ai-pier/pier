import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { pickPierSelectOption } from './helpers/pier-select.ts';

async function until(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(40);
  }
  throw new Error('Timeout waiting for: ' + label);
}

function makeAdapter(projectDir: string) {
  const now = new Date().toISOString();
  const s1: NativeSession = {
    nativeId: 'coord-main',
    title: 'External Coordinator Main',
    cwd: projectDir,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  const s2: NativeSession = {
    nativeId: 'caller-one',
    title: 'Caller Session',
    cwd: projectDir,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  const map = new Map<string, NativeSession>([
    [s1.nativeId, s1],
    [s2.nativeId, s2],
  ]);
  const sent: Array<{ id: string; text: string }> = [];
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportsDisallowedTools: true,
    async list() {
      return [...map.values()];
    },
    async lookup(id) {
      const s = map.get(id);
      if (!s) throw new PierError('session_not_found', '会话不存在', 404);
      return s;
    },
    async read(id) {
      const session = await this.lookup(id);
      return {
        session,
        messages: [{ id: 'u1', turnId: 't1', role: 'user', text: session.title, at: now }],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(id, text) {
      await this.lookup(id);
      sent.push({ id, text });
      return { nativeId: id, turnId: `t-${sent.length}` };
    },
  };
  return { adapter, sent };
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth,
    `${label}: expected scrollWidth (${metrics.scrollWidth}) <= innerWidth (${metrics.innerWidth})`,
  );
}

test(
  'External Coordinator Web UI: Uplink coordinator_inbox allowlist/clear + Matters Directory drawer register/search/call/disable/audit across light/dark and 390px/1440px',
  { timeout: 90_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-ext-coord-web-'));
    const projectDir = join(root, 'workspace');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    // Central Hub
    const centralDir = join(root, 'central');
    const centralJournal = new SendJournal(centralDir);
    const centralDevices = new DevicesStore(centralDir, 'Central Hub');
    const centralHub = new DeviceHub(centralDevices);
    const centralServer = buildServer({
      service: new FederatedService([], () => true, centralHub, centralJournal),
      journal: centralJournal,
      hub: centralHub,
      providers: new ProviderStore(centralDir, {}),
      webRoot: resolve('apps/web/dist'),
    });
    const centralUrl = await centralServer.listen({ host: '127.0.0.1', port: 0 });
    const centralClient = new PierClient({ baseUrl: centralUrl, token: centralJournal.token });

    // Local Hub with Matters plugin
    const localDir = join(root, 'local');
    const localJournal = new SendJournal(localDir);
    const localDevices = new DevicesStore(localDir, 'Local Personal Hub');
    const localHub = new DeviceHub(localDevices);
    const { adapter, sent } = makeAdapter(projectDir);
    const localService = new FederatedService(
      [{ adapter, source: 'local-src' }],
      () => true,
      localHub,
      localJournal,
    );
    const localNode = new DeviceNode(localDevices, localService, localJournal);
    const nonAdminToken = 'non-admin-user-token';
    const localServer = buildServer({
      service: localService,
      journal: localJournal,
      hub: localHub,
      node: localNode,
      providers: new ProviderStore(localDir, {}),
      plugins: [createMattersPlugin()],
      webRoot: resolve('apps/web/dist'),
      policy: {
        resolvePrincipal(req) {
          if (req.headers.authorization === `Bearer ${nonAdminToken}`) {
            return { id: 'viewer-user', role: 'user' as const };
          }
          return undefined;
        },
      },
    });
    const localUrl = await localServer.listen({ host: '127.0.0.1', port: 0 });
    const localClient = new PierClient({ baseUrl: localUrl, token: localJournal.token });
    const localSessions = (await localClient.list()).sessions;
    const coordMainId = localSessions.find((s) => s.nativeId === 'coord-main')!.id;

    t.after(async () => {
      await localServer.close();
      await centralServer.close();
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript((token: string) => {
      window.sessionStorage.setItem('ai-pier.token', token);
    }, localJournal.token);

    const page = await context.newPage();
    await page.goto(`${localUrl}/`);

    // --- 1. UplinkManagerSection: add coordinator_inbox with allowlisted session + clear ---
    await page.getByRole('button', { name: /设备/ }).first().click();
    await page.getByTestId('uplinks-section').waitFor();
    await page.getByTestId('uplink-open-add-btn').click();

    const pairCode = await centralClient.createDevicePairCode({ origin: centralUrl });
    await page.getByTestId('uplink-origin-input').fill(centralUrl);
    await page.getByTestId('uplink-credential-input').fill(pairCode.code);
    await pickPierSelectOption(page, page.getByTestId('uplink-access-select'), 'coordinator_inbox');
    await page.getByTestId('uplink-allowed-sessions-input').fill(coordMainId);
    await page.getByTestId('uplink-disallowed-tools-input').fill('Bash');
    await page.getByTestId('uplink-submit-add-btn').click();

    await until(async () => (await localClient.listUplinks()).length === 1, 'uplink created in UI');
    const uplink = (await localClient.listUplinks())[0]!;
    assert.equal(uplink.policy.access, 'coordinator_inbox');
    assert.deepEqual(uplink.policy.allowedSessionIds, [coordMainId]);
    assert.deepEqual(uplink.policy.disallowedTools, ['Bash']);

    // Edit & click one-click clear allowed sessions
    await page.getByTestId(`uplink-edit-${uplink.id}`).click();
    await page.getByTestId(`uplink-edit-clear-sessions-${uplink.id}`).click();
    await page.getByTestId(`uplink-edit-save-${uplink.id}`).click();
    await until(
      async () =>
        ((await localClient.listUplinks())[0]?.policy.allowedSessionIds?.length ?? 0) === 0,
      'allowedSessionIds cleared via UI',
    );

    // Check 390px + dark mode layout in Devices modal
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, 'Devices uplink 390px light');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertNoHorizontalOverflow(page, 'Devices uplink 390px dark');

    // Close Devices modal and return to 1440px light
    await page.locator('.new-session-overlay').getByRole('button', { name: '关闭' }).click();
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.setViewportSize({ width: 1440, height: 900 });

    // --- 2. Matters External Directory modal: register, search, call, audit log, disable ---
    await page.getByTestId('open-directory-btn').waitFor();
    await page.getByTestId('open-directory-btn').click();
    await page.getByTestId('matter-directory-modal').waitFor();

    await page.getByTestId('matter-directory-open-register').click();
    await page.getByTestId('matter-dir-input-name').fill('Payments Lead');
    await page.getByTestId('matter-dir-input-module').fill('payments-api');
    await page.getByTestId('matter-dir-input-session').fill(coordMainId);
    await page.getByTestId('matter-dir-input-owner').fill('Alice');
    await page.getByTestId('matter-dir-input-description').fill('Handles payment API inquiries');
    await page.getByTestId('matter-dir-input-tools').fill('Bash');
    await page.getByTestId('matter-dir-register-submit').click();

    await page.getByTestId('matter-directory-list').waitFor();
    await assertNoHorizontalOverflow(page, 'Directory modal 1440px light');

    // Search filter
    await page.getByTestId('matter-directory-search').fill('payments');
    const cards = page.locator('[data-testid^="matter-dir-card-"]');
    await until(async () => (await cards.count()) === 1, 'filtered directory card visible');
    const cardTestId = await cards.first().getAttribute('data-testid');
    const entryId = cardTestId!.replace('matter-dir-card-', '');

    // Call from modal
    await page.getByTestId(`matter-dir-call-btn-${entryId}`).click();
    await page.getByTestId(`matter-dir-call-text-${entryId}`).fill('Please review v2 webhook');
    await page.getByTestId(`matter-dir-call-submit-${entryId}`).click();
    await until(() => sent.length === 1, 'directory call delivered to adapter');

    // Switch to Audit Log tab
    await page.getByTestId('matter-directory-tab-calls').click();
    await page.getByTestId('matter-directory-calls-list').waitFor();

    // Switch back to Directory tab and test one-click disable
    await page.getByTestId('matter-directory-tab-entries').click();
    await page.getByTestId(`matter-dir-toggle-${entryId}`).click();
    await until(
      () => page.getByTestId(`matter-dir-call-btn-${entryId}`).isDisabled(),
      'call button disabled after toggle',
    );

    // Responsive 390px + dark mode check on Directory modal
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, 'Directory modal 390px light');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertNoHorizontalOverflow(page, 'Directory modal 390px dark');

    // --- 3. Non-admin role="user" must NOT see the Directory entry button ---
    const userContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    t.after(() => userContext.close());
    await userContext.addInitScript((token: string) => {
      window.sessionStorage.setItem('ai-pier.token', token);
    }, nonAdminToken);
    const userPage = await userContext.newPage();
    await userPage.goto(`${localUrl}/`);
    await userPage.getByTestId('matter-empty-onboarding').waitFor();
    assert.equal(
      await userPage.getByTestId('open-directory-btn').count(),
      0,
      'Non-admin user must not see External Coordinator Directory button',
    );
  },
);
