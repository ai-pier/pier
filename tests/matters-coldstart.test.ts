import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type Detail,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import {
  COORDINATOR_COLDSTART_PREVIEW_EN,
  COORDINATOR_COLDSTART_PREVIEW_ZH,
  MattersClient,
  buildCoordinatorColdStartPrompt,
  createMattersPlugin,
} from '../plugins/matters/src/index.ts';
import {
  COORDINATOR_COLDSTART_PREVIEW_EN as NEXT_PREVIEW_EN,
  COORDINATOR_COLDSTART_PREVIEW_ZH as NEXT_PREVIEW_ZH,
  buildCoordinatorColdStartPrompt as buildNextColdStartPrompt,
  createMattersNextPlugin,
} from '../plugins/matters-next/src/index.ts';

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

type Turn = NonNullable<Detail['turns']>[number];

interface FakeSessionRecord {
  session: NativeSession;
  received: string[];
  messages: Message[];
  turns: Turn[];
}

function createFakeAdapter(defaultCwd: string) {
  const records = new Map<string, FakeSessionRecord>();
  let publish: ((change: NativeChange) => void) | undefined;
  let seq = 1;

  function addSession(title: string, cwd = defaultCwd) {
    const nativeId = `fake-${seq++}-${randomUUID().slice(0, 8)}`;
    const now = new Date(Date.now() + seq * 1000).toISOString();
    const rec: FakeSessionRecord = {
      session: { nativeId, title, cwd, updatedAt: now, activity: { state: 'idle' } },
      received: [],
      messages: [
        { id: `u-${seq}`, turnId: `t-${seq}`, role: 'user', text: title, at: now },
        { id: `a-${seq}`, turnId: `t-${seq}`, role: 'assistant', text: '已就绪。', at: now },
      ],
      turns: [{ id: `t-${seq}`, status: 'completed' }],
    };
    records.set(nativeId, rec);
    return rec;
  }

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async permissionModes() {
      return [
        { id: 'full-access', label: '完全访问', description: '直接读写' },
        { id: 'read-only', label: '只读模式', description: '只读核查' },
      ];
    },
    async list() {
      return [...records.values()].map((r) => r.session);
    },
    async lookup(nativeId) {
      const rec = records.get(nativeId);
      if (!rec) throw new PierError('session_not_found', 'missing session', 404);
      return rec.session;
    },
    async read(nativeId) {
      const rec = records.get(nativeId);
      if (!rec) throw new PierError('session_not_found', 'missing session', 404);
      return {
        session: rec.session,
        messages: [...rec.messages],
        turns: [...rec.turns],
        access: { mode: 'reply' },
        replySelection: { permissionMode: 'full-access' },
      };
    },
    async create(cwd, text) {
      const nativeId = `coord-${seq++}-${randomUUID().slice(0, 8)}`;
      const now = new Date(Date.now() + seq * 1000).toISOString();
      const firstLine = text.split('\n')[0]?.trim() || 'Coordinator';
      const rec: FakeSessionRecord = {
        session: {
          nativeId,
          title: firstLine.slice(0, 80),
          cwd,
          updatedAt: now,
          activity: { state: 'idle' },
        },
        received: [text],
        messages: [
          { id: `u-${seq}`, turnId: `t-${seq}`, role: 'user', text, at: now },
          {
            id: `a-${seq}`,
            turnId: `t-${seq}`,
            role: 'assistant',
            text: '收到，开始摸底。',
            at: now,
          },
        ],
        turns: [{ id: `t-${seq}`, status: 'completed' }],
      };
      records.set(nativeId, rec);
      publish?.({ nativeId, scope: 'session' });
      return { nativeId, turnId: `t-${seq}` };
    },
    async observe(listener) {
      publish = listener;
      return () => {
        if (publish === listener) publish = undefined;
      };
    },
    async send(nativeId, text) {
      const rec = records.get(nativeId);
      if (!rec) throw new PierError('session_not_found', 'missing session', 404);
      rec.received.push(text);
      return { nativeId };
    },
  };

  return { adapter, records, addSession };
}

async function assertZeroOverflow(page: Page, selector: string, label: string) {
  const metrics = await page.evaluate((sel) => {
    const doc = document.documentElement;
    const el = document.querySelector<HTMLElement>(sel);
    return {
      docOverflow: doc.scrollWidth - doc.clientWidth,
      elOverflow: el ? el.scrollWidth - el.clientWidth : 0,
    };
  }, selector);
  assert.ok(metrics.docOverflow <= 1, `${label}: doc overflow ${metrics.docOverflow}px`);
  assert.ok(metrics.elOverflow <= 1, `${label}: ${selector} overflow ${metrics.elOverflow}px`);
}

test('buildCoordinatorColdStartPrompt & previews are bilingual, restrained, and symmetric across matters and matters-next', () => {
  assert.equal(COORDINATOR_COLDSTART_PREVIEW_ZH, NEXT_PREVIEW_ZH);
  assert.equal(COORDINATOR_COLDSTART_PREVIEW_EN, NEXT_PREVIEW_EN);

  const zh = buildCoordinatorColdStartPrompt({
    title: 'AI Pier',
    summary: '多设备协作平台',
    cwd: '/repo/pier',
  });
  const zhNext = buildNextColdStartPrompt({
    title: 'AI Pier',
    summary: '多设备协作平台',
    cwd: '/repo/pier',
  });
  assert.equal(zh, zhNext);
  assert.match(zh, /新事项「AI Pier」/);
  assert.match(zh, /事项简介：多设备协作平台/);
  assert.match(zh, /工作目录：\/repo\/pier/);
  assert.ok(zh.includes(COORDINATOR_COLDSTART_PREVIEW_ZH), 'ZH prompt embeds canonical preview');
  assert.match(zh, /只读初步摸底/);
  assert.match(zh, /严禁擅自修改代码/);
  assert.match(zh, /按默认来/);
  assert.match(zh, /git worktree/);
  assert.match(zh, /matter_memory_upsert/);
  assert.match(zh, /preferences/);

  const en = buildCoordinatorColdStartPrompt({
    title: 'Release Hub',
    summary: 'Coordinate v1 launch',
    cwd: '/workspace/release',
    locale: 'en',
  });
  const enNext = buildNextColdStartPrompt({
    title: 'Release Hub',
    summary: 'Coordinate v1 launch',
    cwd: '/workspace/release',
    locale: 'en',
  });
  assert.equal(en, enNext);
  assert.match(en, /new matter "Release Hub"/);
  assert.match(en, /Summary: Coordinate v1 launch/);
  assert.match(en, /Working directory: \/workspace\/release/);
  assert.ok(en.includes(COORDINATOR_COLDSTART_PREVIEW_EN), 'EN prompt embeds canonical preview');
  assert.match(en, /Strictly read-only/);
  assert.match(en, /use defaults/);
  assert.match(en, /git worktrees/);
  assert.match(en, /matter_memory_upsert/);
  assert.match(en, /preferences/);

  const minimal = buildCoordinatorColdStartPrompt({ title: 'Minimal' });
  assert.doesNotMatch(minimal, /事项简介：/);
  assert.doesNotMatch(minimal, /工作目录：/);
});

test(
  'plugins/matters bootstrap API & CLI --cold-start support blank-prompt cold-start with zero regression',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-coldstart-'));
    const workDir = join(dir, 'repo');
    mkdirSync(workDir, { recursive: true });
    const fake = createFakeAdapter(workDir);
    const existing = fake.addSession('Existing Session', workDir);

    const service = new PierService(
      [{ adapter: fake.adapter, source: workDir, label: 'Codex' }],
      () => true,
    );
    const journal = new SendJournal(dir);
    const server = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin({ coalesceMs: 50 })],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const port = new URL(base).port;
    t.after(async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const existingId = (await client.list()).sessions.find(
      (s) => s.nativeId === existing.session.nativeId,
    )!.id;

    // 1. Cold-start ZH (no prompt, auto-inferred agent)
    const zhRes = await matters.bootstrapMatter({
      title: '冷启动项目',
      summary: '先摸底再定偏好',
      launchCoordinator: true,
      cwd: workDir,
    });
    assert.ok(zhRes.coordinatorSessionId);
    assert.equal(zhRes.binding?.role, 'coordinator');
    assert.equal(zhRes.binding?.contextMode, 'collaborate');
    assert.equal(zhRes.coordinatorHint, undefined);
    const zhReceived = fake.records.get(zhRes.receipt!.nativeId)!.received[0];
    assert.ok(
      zhReceived.startsWith(
        buildCoordinatorColdStartPrompt({
          title: '冷启动项目',
          summary: '先摸底再定偏好',
          cwd: workDir,
          locale: 'zh',
        }),
      ),
    );
    assert.match(zhReceived, /<pier-matter>/);

    // 2. Cold-start EN with blank whitespace prompt
    const enRes = await matters.bootstrapMatter({
      title: 'Cold Start EN',
      prompt: '   ',
      launchCoordinator: true,
      locale: 'en',
      cwd: workDir,
    });
    assert.ok(enRes.coordinatorSessionId);
    const enReceived = fake.records.get(enRes.receipt!.nativeId)!.received[0];
    assert.ok(
      enReceived.startsWith(
        buildCoordinatorColdStartPrompt({
          title: 'Cold Start EN',
          cwd: workDir,
          locale: 'en',
        }),
      ),
    );

    // 3. Custom prompt is preserved verbatim even when launchCoordinator=true
    const customRes = await matters.bootstrapMatter({
      title: 'Custom Prompt Matter',
      prompt: 'Exact custom coordinator prompt',
      launchCoordinator: true,
      cwd: workDir,
    });
    const customReceived = fake.records.get(customRes.receipt!.nativeId)!.received[0];
    assert.ok(customReceived.startsWith('Exact custom coordinator prompt\n\n<pier-matter>'));

    // 4. Empty matter when launchCoordinator is omitted or false
    const emptyFalse = await matters.bootstrapMatter({
      title: 'Empty Shell False',
      launchCoordinator: false,
    });
    assert.equal(emptyFalse.coordinatorSessionId, undefined);
    assert.equal(emptyFalse.binding, undefined);
    assert.equal(emptyFalse.coordinatorHint, undefined);

    // 4b. In-place coordinator promotion returns a compact, pull-based coordinatorHint; member assign omits it
    const inPlaceRes = await matters.bootstrapMatter({
      title: 'In-Place Lead Matter',
      coordinatorSessionId: existingId,
    });
    assert.equal(inPlaceRes.binding?.role, 'coordinator');
    assert.ok(inPlaceRes.coordinatorHint && inPlaceRes.coordinatorHint.length <= 120);
    assert.match(inPlaceRes.coordinatorHint, /In-Place Lead Matter/);
    const demotedMember = await matters.assignSessionMatter(emptyFalse.matter.id, {
      sessionId: existingId,
      role: 'member',
    });
    assert.equal(demotedMember.coordinatorHint, undefined);
    const promotedLead = await matters.assignSessionMatter(emptyFalse.matter.id, {
      sessionId: existingId,
      role: 'coordinator',
    });
    assert.ok(promotedLead.coordinatorHint && promotedLead.coordinatorHint.length <= 120);
    assert.match(promotedLead.coordinatorHint, /Empty Shell False/);

    // 5. Validation conflicts leave zero orphan matters
    const countBefore = (await matters.listMatters()).length;
    for (const invalid of [
      {
        title: 'Conflict',
        coordinatorSessionId: existingId,
        launchCoordinator: true,
        cwd: workDir,
      },
      { title: 'Missing Cwd', launchCoordinator: true },
      { title: 'Blank Prompt No Flag', prompt: '   ', cwd: workDir },
    ]) {
      await assert.rejects(
        () => matters.bootstrapMatter(invalid as never),
        (err: unknown) => err instanceof PierClientError && err.status === 400,
      );
    }
    assert.equal((await matters.listMatters()).length, countBefore);

    // 6. CLI `pier matter start --cold-start` defaults cwd to process.cwd() and rejects --session conflict
    const cliEnv = {
      ...process.env,
      HOME: dir,
      PIER_STATE_DIR: dir,
      PIER_PORT: port,
      PIER_PLUGINS: resolve('plugins/matters'),
    };
    const cliOut = await execFileAsync(
      process.execPath,
      [cliEntry, 'matter', 'start', 'CLI Cold-Start Matter', '--cold-start'],
      { cwd: workDir, env: cliEnv },
    );
    const cliJson = JSON.parse(cliOut.stdout) as {
      coordinatorSessionId?: string;
      receipt?: { nativeId: string };
    };
    assert.ok(cliJson.coordinatorSessionId);
    const cliPrompt = fake.records.get(cliJson.receipt!.nativeId)!.received[0];
    assert.ok(
      cliPrompt.startsWith(
        buildCoordinatorColdStartPrompt({ title: 'CLI Cold-Start Matter', cwd: workDir }),
      ),
    );
    await assert.rejects(() =>
      execFileAsync(
        process.execPath,
        [cliEntry, 'matter', 'start', 'CLI Conflict', '--session', existingId, '--cold-start'],
        { cwd: workDir, env: cliEnv },
      ),
    );
  },
);

test(
  'plugins/matters-next bootstrap API & CLI --cold-start support blank-prompt cold-start with zero regression',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-mn-coldstart-'));
    const workDir = join(dir, 'repo');
    mkdirSync(workDir, { recursive: true });
    const fake = createFakeAdapter(workDir);
    const existing = fake.addSession('Existing Local', workDir);

    const service = new PierService(
      [{ adapter: fake.adapter, source: workDir, label: 'Codex' }],
      () => true,
    );
    const journal = new SendJournal(dir);
    const server = buildServer({
      service,
      journal,
      plugins: [createMattersNextPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const port = new URL(base).port;
    t.after(async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const existingId = (await client.list()).sessions.find(
      (s) => s.nativeId === existing.session.nativeId,
    )!.id;

    async function api(method: 'GET' | 'POST', path: string, payload?: object, expected = 200) {
      const res = await server.inject({
        method,
        url: '/api/matters-next' + path,
        headers: { authorization: 'Bearer ' + journal.token },
        payload,
      });
      assert.equal(res.statusCode, expected, `${method} ${path}: ${res.body}`);
      return res.json();
    }

    // 1. Cold-start ZH (no prompt, auto-inferred agent)
    const zhRes = await api('POST', '/bootstrap', {
      title: 'Next 冷启动',
      summary: '自动摸底与偏好确认',
      launchCoordinator: true,
      cwd: workDir,
    });
    assert.ok(zhRes.coordinatorSessionId);
    assert.equal(zhRes.binding.role, 'coordinator');
    const zhReceived = fake.records.get(zhRes.receipt.nativeId)!.received[0];
    assert.ok(
      zhReceived.startsWith(
        buildNextColdStartPrompt({
          title: 'Next 冷启动',
          summary: '自动摸底与偏好确认',
          cwd: workDir,
          locale: 'zh',
        }),
      ),
    );
    assert.match(zhReceived, /<pier-matter>/);

    // 2. Cold-start EN with blank whitespace prompt
    const enRes = await api('POST', '/bootstrap', {
      title: 'Next Cold EN',
      prompt: '   ',
      launchCoordinator: true,
      locale: 'en',
      cwd: workDir,
    });
    const enReceived = fake.records.get(enRes.receipt.nativeId)!.received[0];
    assert.ok(
      enReceived.startsWith(
        buildNextColdStartPrompt({ title: 'Next Cold EN', cwd: workDir, locale: 'en' }),
      ),
    );

    // 3. Custom prompt preserved verbatim
    const customRes = await api('POST', '/bootstrap', {
      title: 'Next Custom',
      prompt: 'Keep my exact next prompt',
      launchCoordinator: true,
      agent: 'codex',
      cwd: workDir,
    });
    const customReceived = fake.records.get(customRes.receipt.nativeId)!.received[0];
    assert.ok(customReceived.startsWith('Keep my exact next prompt\n\n<pier-matter>'));

    // 4. Empty matter when launchCoordinator=false
    const emptyRes = await api('POST', '/bootstrap', {
      title: 'Next Empty Shell',
      launchCoordinator: false,
    });
    assert.equal(emptyRes.coordinatorSessionId, undefined);

    // 5. Validation conflicts leave zero orphan matters
    const beforeCount = (await api('GET', '/matters')).matters.length;
    await api(
      'POST',
      '/bootstrap',
      {
        title: 'Conflict',
        coordinatorSessionId: existingId,
        launchCoordinator: true,
        cwd: workDir,
      },
      400,
    );
    await api('POST', '/bootstrap', { title: 'Missing Cwd', launchCoordinator: true }, 400);
    await api('POST', '/bootstrap', { title: 'Blank Prompt', prompt: '   ', cwd: workDir }, 400);
    assert.equal((await api('GET', '/matters')).matters.length, beforeCount);

    // 6. CLI `pier matter start --cold-start`
    const cliEnv = {
      ...process.env,
      HOME: dir,
      PIER_STATE_DIR: dir,
      PIER_PORT: port,
      PIER_PLUGINS: resolve('plugins/matters-next'),
    };
    const cliOut = await execFileAsync(
      process.execPath,
      [cliEntry, 'matter', 'start', 'CLI Next Cold-Start', '--cold-start'],
      { cwd: workDir, env: cliEnv },
    );
    const cliJson = JSON.parse(cliOut.stdout) as {
      coordinatorSessionId?: string;
      receipt?: { nativeId: string };
    };
    assert.ok(cliJson.coordinatorSessionId);
    const cliPrompt = fake.records.get(cliJson.receipt!.nativeId)!.received[0];
    assert.ok(
      cliPrompt.startsWith(
        buildNextColdStartPrompt({ title: 'CLI Next Cold-Start', cwd: workDir }),
      ),
    );
    await assert.rejects(() =>
      execFileAsync(
        process.execPath,
        [cliEntry, 'matter', 'start', 'Conflict', '--session', existingId, '--cold-start'],
        { cwd: workDir, env: cliEnv },
      ),
    );
  },
);

test(
  'Playwright E2E: plugins/matters cold-start blank submit, template fill, light/dark & 390px mobile',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-coldstart-web-'));
    const workDir = join(dir, 'repo');
    mkdirSync(workDir, { recursive: true });
    const fake = createFakeAdapter(workDir);
    const seed = fake.addSession('Seed Session', workDir);

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: fake.adapter, source: workDir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin({ coalesceMs: 50 })],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const seedId = (await client.list()).sessions.find(
      (s) => s.nativeId === seed.session.nativeId,
    )!.id;

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.route('**/api/devices', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'test-hub', name: 'Test', role: 'hub', devices: [] }),
      }),
    );

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector(`[data-session-id="${seedId}"]`);

    // 1. Toggle launch ON with blank prompt -> cold-start hint + env expand + zero overflow (desktop & mobile, light & dark)
    await page.getByTestId('create-matter-btn').click();
    const drawer = page.getByTestId('matter-drawer');
    await drawer.waitFor();
    assert.equal(await drawer.getByTestId('matter-bootstrap-env').count(), 0);
    assert.equal(await drawer.getByTestId('matter-bootstrap-prompt').count(), 0);
    assert.equal(await drawer.getByTestId('matter-create-advanced').getAttribute('open'), null);
    await drawer.getByTestId('matter-create-advanced').locator('summary').click();
    assert.equal(await drawer.getByTestId('matter-create-max-rounds').inputValue(), '20');
    assert.equal(await drawer.getByTestId('matter-create-max-rounds').getAttribute('max'), '100');
    await drawer.getByTestId('matter-create-advanced').locator('summary').click();
    await drawer.getByTestId('matter-create-title').fill('冷启动测试事项');
    await drawer.getByTestId('matter-bootstrap-launch-toggle').check();
    await drawer.getByTestId('matter-bootstrap-env').waitFor();
    await drawer.getByTestId('matter-bootstrap-coldstart-hint').waitFor();
    assert.match(
      (await drawer.getByTestId('matter-create-submit').textContent()) ?? '',
      /创建并启动主控/,
    );

    await assertZeroOverflow(page, '[data-testid="matter-drawer"]', 'matters-1440-light');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertZeroOverflow(page, '[data-testid="matter-drawer"]', 'matters-1440-dark');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await assertZeroOverflow(page, '[data-testid="matter-drawer"]', 'matters-390-light');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertZeroOverflow(page, '[data-testid="matter-drawer"]', 'matters-390-dark');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

    await drawer.getByTestId('matter-create-submit').click();
    await drawer.waitFor({ state: 'detached' });
    await page
      .locator('[data-testid="matter-focus-head"]', { hasText: '冷启动测试事项' })
      .waitFor();

    const ws1 = await matters.mattersWorkspace();
    const coldMatter = ws1.matters.find((m) => m.title === '冷启动测试事项')!;
    const coldBinding = ws1.bindings.find(
      (b) => b.matterId === coldMatter.id && b.role === 'coordinator',
    )!;
    const coldSession = (await client.list()).sessions.find((s) => s.id === coldBinding.sessionId)!;
    assert.ok(coldSession, 'Expected launched cold-start coordinator session in catalog');
    assert.ok(
      fake.records
        .get(coldSession.nativeId)!
        .received[0].startsWith(
          buildCoordinatorColdStartPrompt({ title: '冷启动测试事项', cwd: workDir, locale: 'zh' }),
        ),
    );

    // 2. Click "填入冷启动模板" -> auto-checks toggle, fills editable preview, custom edit sent verbatim
    await page.getByTestId('create-matter-btn').click();
    await drawer.waitFor();
    await drawer.getByTestId('matter-create-title').fill('模板编辑事项');
    await drawer.getByTestId('matter-bootstrap-fill-template').click();
    assert.equal(await drawer.getByTestId('matter-bootstrap-launch-toggle').isChecked(), true);
    const filled = await drawer.getByTestId('matter-bootstrap-prompt').inputValue();
    assert.equal(filled, COORDINATOR_COLDSTART_PREVIEW_ZH);
    const edited = filled + '\n额外偏好：前端改完必须补移动端截图。';
    await drawer.getByTestId('matter-bootstrap-prompt').fill(edited);
    await drawer.getByTestId('matter-create-submit').click();
    await drawer.waitFor({ state: 'detached' });
    await page.locator('[data-testid="matter-focus-head"]', { hasText: '模板编辑事项' }).waitFor();

    const ws2 = await matters.mattersWorkspace();
    const tmplMatter = ws2.matters.find((m) => m.title === '模板编辑事项')!;
    const tmplBinding = ws2.bindings.find(
      (b) => b.matterId === tmplMatter.id && b.role === 'coordinator',
    )!;
    const tmplSession = (await client.list()).sessions.find((s) => s.id === tmplBinding.sessionId)!;
    assert.ok(tmplSession, 'Expected launched template-edited coordinator session in catalog');
    assert.ok(fake.records.get(tmplSession.nativeId)!.received[0].startsWith(edited));

    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('; ')}`);
  },
);

test(
  'Playwright E2E: plugins/matters-next cold-start blank submit, template fill, light/dark & 390px mobile',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-mn-coldstart-web-'));
    const workDir = join(dir, 'repo');
    mkdirSync(workDir, { recursive: true });
    const fake = createFakeAdapter(workDir);
    fake.addSession('Seed Next Session', workDir);

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: fake.adapter, source: workDir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersNextPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.route('**/api/devices', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'test-hub', name: 'Test', role: 'hub', devices: [] }),
      }),
    );

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.getByTestId('mn-create-matter-btn').waitFor();

    // 1. Check launch toggle, leave prompt BLANK -> cold-start hint shown, submits cleanly without error
    await page.getByTestId('mn-create-matter-btn').click();
    const drawer = page.getByTestId('mn-drawer');
    await drawer.waitFor();
    await drawer.getByTestId('mn-create-title').fill('Next 留空冷启动');
    await drawer.getByTestId('mn-bootstrap-launch-toggle').check();
    await drawer.getByTestId('mn-bootstrap-cwd').fill(workDir);
    await drawer.getByTestId('mn-bootstrap-coldstart-hint').waitFor();

    await assertZeroOverflow(page, '[data-testid="mn-drawer"]', 'mn-1440-light');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertZeroOverflow(page, '[data-testid="mn-drawer"]', 'mn-1440-dark');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await assertZeroOverflow(page, '[data-testid="mn-drawer"]', 'mn-390-light');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertZeroOverflow(page, '[data-testid="mn-drawer"]', 'mn-390-dark');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

    await drawer.getByTestId('mn-create-submit').click();
    await drawer.waitFor({ state: 'detached' });
    await page.getByTestId('mn-header-matter').getByText('Next 留空冷启动').waitFor();
    await page.getByTestId('mn-header-matter').getByText('主控').waitFor();
    assert.equal(await page.getByTestId('mn-thread-banner').count(), 0);

    const launchedRec = [...fake.records.values()].find((r) =>
      r.received[0]?.startsWith(
        buildNextColdStartPrompt({ title: 'Next 留空冷启动', cwd: workDir, locale: 'zh' }),
      ),
    );
    assert.ok(launchedRec, 'Expected coordinator created with ZH cold-start prompt');

    // 2. Fill editable cold-start template, tweak it, and submit
    await page.getByTestId('mn-create-matter-btn').click();
    await drawer.waitFor();
    await drawer.getByTestId('mn-create-title').fill('Next 模板微调');
    await drawer.getByTestId('mn-bootstrap-launch-toggle').check();
    await drawer.getByTestId('mn-bootstrap-cwd').fill(workDir);
    await drawer.getByTestId('mn-bootstrap-fill-template').click();
    const filled = await drawer.getByTestId('mn-bootstrap-prompt').inputValue();
    assert.equal(filled, NEXT_PREVIEW_ZH);
    assert.equal(await drawer.getByTestId('mn-bootstrap-coldstart-hint').count(), 0);
    const edited = filled + '\n补充要求：优先走只读方案评审。';
    await drawer.getByTestId('mn-bootstrap-prompt').fill(edited);
    await drawer.getByTestId('mn-create-submit').click();
    await drawer.waitFor({ state: 'detached' });

    const editedRec = [...fake.records.values()].find((r) => r.received[0]?.startsWith(edited));
    assert.ok(editedRec, 'Expected coordinator created with user-edited template prompt');

    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('; ')}`);
  },
);
