import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright';
import { createCoreCliProgram } from '../apps/daemon/src/cli-program.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/client.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { MattersClient } from '../plugins/matters/src/client.ts';
import { registerCli } from '../plugins/matters/src/cli.ts';

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
type CommanderCommand = ReturnType<typeof createCoreCliProgram>;
const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const { Command } = daemonRequire('commander') as { Command: new () => CommanderCommand };

async function createWebFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-matters-wd-dw-web-'));
  const leadNative = '11111111-1111-4111-8111-111111111111';
  const childNative = '22222222-2222-4222-8222-222222222222';
  const child2Native = '33333333-3333-4333-8333-333333333333';

  const sessions = new Map<string, NativeSession>([
    [
      leadNative,
      {
        nativeId: leadNative,
        title: 'Coordinator Lead',
        activity: { state: 'idle' },
        cwd: root,
        updatedAt: '2026-12-23T12:00:00.000Z',
      },
    ],
    [
      childNative,
      {
        nativeId: childNative,
        title: 'Worker Alpha',
        activity: { state: 'running' },
        cwd: root,
        updatedAt: '2026-12-23T12:00:00.000Z',
      },
    ],
    [
      child2Native,
      {
        nativeId: child2Native,
        title: 'Worker Beta',
        activity: { state: 'idle' },
        cwd: root,
        updatedAt: '2026-12-23T12:00:00.000Z',
      },
    ],
  ]);

  const adapter: Adapter = {
    agent: 'codex',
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
      return {
        session: s,
        messages: [{ id: 'm1', role: 'assistant', text: 'Working on task', at: s.updatedAt }],
        access: { mode: 'reply' },
      };
    },
    async observe() {
      return () => undefined;
    },
    async create(cwd, _text) {
      const nativeId = 'created-' + Math.random().toString(36).slice(2, 10);
      sessions.set(nativeId, {
        nativeId,
        title: 'Dispatched Child',
        activity: { state: 'running' },
        cwd,
        updatedAt: new Date().toISOString(),
      });
      return { nativeId };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const providers = new ProviderStore(join(root, 'providers'), {});
  const service = new PierService([{ adapter, source: 'codex-src' }], () => true);
  const all = (await service.list()).sessions;
  const leadId = all.find((s) => s.nativeId === leadNative)!.id;
  const childId = all.find((s) => s.nativeId === childNative)!.id;
  const child2Id = all.find((s) => s.nativeId === child2Native)!.id;

  const journal = new SendJournal(join(root, 'journal'));
  const server = buildServer({
    service,
    journal,
    providers,
    plugins: [createMattersPlugin({ coalesceMs: 60_000 })],
    webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const sdk = new PierClient({ baseUrl: base, token: journal.token });
  const matters = new MattersClient(sdk);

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

  return { root, base, token: journal.token, sdk, matters, browser, leadId, childId, child2Id };
}

test(
  'HTTP + CLI round-trip for doneWhen[] checkoff and stallTimeoutMs policy/override',
  { timeout: 60_000 },
  async (t) => {
    const env = await createWebFixture(t);

    async function runCli(args: string[]): Promise<unknown> {
      const program = new Command();
      program.exitOverride();
      let captured: unknown;
      registerCli({
        program,
        client: () => env.sdk,
        output: (val: unknown) => {
          captured = val;
        },
        config: { dataDir: env.root },
        pluginDataDir: env.root,
        env: process.env,
        options: {},
      } as unknown as Parameters<typeof registerCli>[0]);
      await program.parseAsync(['node', 'pier', ...args]);
      return captured;
    }

    // 1. CLI create matter with --stall-timeout 15m and --json
    const created = (await runCli([
      'matter',
      'create',
      'CLI Watchdog Matter',
      '--stall-timeout',
      '15m',
      '--stall-escalation-alerts',
      '2',
      '--json',
    ])) as {
      id: string;
      policy: { defaultStallTimeoutMs?: number; stallEscalationAlerts?: number };
    };
    assert.equal(created.policy.defaultStallTimeoutMs, 900_000);
    assert.equal(created.policy.stallEscalationAlerts, 2);

    // 2. CLI delegate with repeatable --done-when & --stall-timeout
    const delegated = (await runCli([
      'matter',
      'delegate',
      created.id,
      env.leadId,
      env.childId,
      '--goal',
      'Verify CLI checklist flow',
      '--done-when',
      'API contract tests green',
      '--done-when',
      'Mobile layout checked',
      '--stall-timeout',
      '10m',
      '--json',
    ])) as {
      id: string;
      stallTimeoutMs?: number;
      doneWhen?: Array<{ id: string; text: string; status: string; evidence?: string }>;
    };
    assert.equal(delegated.stallTimeoutMs, 600_000);
    assert.equal(delegated.doneWhen?.length, 2);
    assert.equal(delegated.doneWhen?.[0]?.id, 'dw-1');

    // 3. CLI delegation --check item verification + --stall-timeout inherit
    const checked = (await runCli([
      'matter',
      'delegation',
      delegated.id,
      '--check',
      'dw-1=passed::All API tests pass',
      '--stall-timeout',
      'inherit',
      '--json',
    ])) as {
      stallTimeoutMs?: number;
      doneWhen?: Array<{ id: string; status: string; evidence?: string }>;
    };
    assert.equal(checked.stallTimeoutMs, undefined);
    assert.equal(checked.doneWhen?.[0]?.status, 'passed');
    assert.equal(checked.doneWhen?.[0]?.evidence, 'All API tests pass');
    assert.equal(checked.doneWhen?.[1]?.status, 'pending');

    // 4. CLI dispatch with --done-when & --stall-timeout
    const dispatched = (await runCli([
      'matter',
      'dispatch',
      created.id,
      '--supervisor',
      env.leadId,
      '--agent',
      'codex',
      '--cwd',
      env.root,
      '--goal',
      'Dispatched checklist task',
      '--done-when',
      'Build succeeds',
      '--stall-timeout',
      '20m',
      '--json',
    ])) as { delegationId?: string };
    assert.ok(dispatched.delegationId);
    const fetched = (await runCli([
      'matter',
      'delegation',
      dispatched.delegationId!,
      '--json',
    ])) as {
      stallTimeoutMs?: number;
      doneWhen?: Array<{ id: string; text: string; status: string }>;
    };
    assert.equal(fetched.stallTimeoutMs, 1_200_000);
    assert.equal(fetched.doneWhen?.[0]?.text, 'Build succeeds');
  },
);

test(
  'Web UI DoneWhenChecklist interactive checkoff, evidence saving, and StallWatchdog badge render cleanly in light/dark and 390px narrow screen',
  { timeout: 180_000 },
  async (t) => {
    const env = await createWebFixture(t);

    const matter = await env.matters.createMatter({
      title: 'Web Checklist & Watchdog',
      summary: 'Verify structured checklist and stall watchdog badges in UI',
      policy: { defaultStallTimeoutMs: 600_000 },
    });
    await env.matters.assignSessionMatter(matter.id, {
      sessionId: env.leadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await env.matters.assignSessionMatter(matter.id, {
      sessionId: env.childId,
      role: 'member',
      contextMode: 'collaborate',
    });
    const delegation = await env.matters.createDelegation({
      matterId: matter.id,
      supervisorSessionId: env.leadId,
      childSessionId: env.childId,
      goal: 'Deliver watchdog + doneWhen checklist',
      doneWhen: ['SQLite & PostgreSQL symmetry verified', '390px mobile layout has zero overflow'],
    });

    const viewports: Array<{ width: number; height: number; theme: 'light' | 'dark' }> = [
      { width: DESKTOP.width, height: DESKTOP.height, theme: 'light' },
      { width: DESKTOP.width, height: DESKTOP.height, theme: 'dark' },
      { width: PHONE.width, height: PHONE.height, theme: 'light' },
      { width: PHONE.width, height: PHONE.height, theme: 'dark' },
    ];

    const page = await env.browser.newPage({
      viewport: { width: DESKTOP.width, height: DESKTOP.height },
      locale: 'zh-CN',
      serviceWorkers: 'block',
    });
    await page.route('**/api/devices', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'test-hub', name: 'Test', role: 'hub', devices: [] }),
      }),
    );
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${env.base}/#token=${encodeURIComponent(env.token)}`);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    await page.locator(`[data-session-id="${env.leadId}"]`).first().click();

    // Open Matter Drawer via ThreadHeader matter badge
    const badge = page.getByTestId('thread-matter-badge').first();
    await badge.waitFor();
    await badge.click();

    const drawer = page.getByTestId('matter-drawer');
    await drawer.waitFor();

    // Verify zero native <select> or <datalist> in drawer
    assert.equal(await drawer.locator('select, datalist').count(), 0);

    // Verify policy stall timeout pill and delegation watchdog badge + checklist
    await drawer.getByTestId('matter-policy-stall-pill').waitFor();
    const stallBadge = drawer.getByTestId(`delegation-stall-badge-${delegation.id}`);
    await stallBadge.waitFor();
    assert.equal(await stallBadge.getAttribute('data-stall-state'), 'watching');

    const checklist = drawer.getByTestId(`delegation-done-when-${delegation.id}`);
    await checklist.waitFor();

    // Interactive checkoff + evidence verification
    const countBadge = drawer.getByTestId(`delegation-done-when-count-${delegation.id}`);
    assert.match((await countBadge.textContent()) ?? '', /0\/2/);

    await drawer.getByTestId('done-when-toggle-dw-1').click();
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`[data-testid="delegation-done-when-count-${id}"]`)
          ?.textContent?.includes('1/2'),
      delegation.id,
    );

    await drawer.getByTestId('done-when-evidence-btn-dw-1').click();
    await drawer.getByTestId('done-when-evidence-input-dw-1').fill('PGlite + SQLite both green');
    await drawer.getByTestId('done-when-evidence-save-dw-1').click();
    await drawer.getByTestId('done-when-evidence-text-dw-1').waitFor();
    assert.match(
      (await drawer.getByTestId('done-when-evidence-text-dw-1').textContent()) ?? '',
      /PGlite \+ SQLite both green/,
    );

    // Verify persisted on backend
    const snapshot = await env.matters.getMatter(matter.id);
    const saved = snapshot.delegations.find((d) => d.id === delegation.id);
    assert.equal(saved?.doneWhen?.[0]?.status, 'passed');
    assert.equal(saved?.doneWhen?.[0]?.evidence, 'PGlite + SQLite both green');

    // Verify zero horizontal overflow across Desktop Light/Dark and 390x844 Mobile Light/Dark
    for (const view of viewports) {
      await page.setViewportSize({ width: view.width, height: view.height });
      await page.evaluate(
        (theme) => document.documentElement.setAttribute('data-theme', theme),
        view.theme,
      );
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(
        overflow <= 1,
        `document horizontal overflow ${overflow}px at ${view.width}x${view.height} ${view.theme}`,
      );
      const drawerOverflow = await drawer.evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(
        drawerOverflow <= 1,
        `drawer overflow ${drawerOverflow}px at ${view.width}x${view.height} ${view.theme}`,
      );
      const checklistOverflow = await checklist.evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(
        checklistOverflow <= 1,
        `checklist overflow ${checklistOverflow}px at ${view.width}x${view.height} ${view.theme}`,
      );
      assert.equal(await drawer.locator('select, datalist').count(), 0);
    }

    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
    await page.close();
  },
);
