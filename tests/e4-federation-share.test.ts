import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium, type Browser, type Page } from 'playwright';
import {
  PierError,
  type Adapter,
  type NativeChange,
  type NativeSession,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadPluginHost } from '../apps/daemon/src/plugins.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { runAllPluginsShare403Matrix } from '../scripts/release-confidence/all-plugins-probes.ts';
import {
  assertNoHorizontalOverflow,
  initJourneyGitWorkspace,
} from '../scripts/release-confidence/journey-fixture.ts';
import {
  buildAllOfficialPluginManifest,
  waitForCondition,
} from '../scripts/release-confidence/process-harness.ts';

const execFileAsync = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '..');
const cliEntry = resolve(repoRoot, 'apps/daemon/src/cli.ts');
const webDistDir = resolve(repoRoot, 'apps/web/dist');
const QUADRANTS = [
  { width: 1440, height: 900, theme: 'light' as const },
  { width: 1440, height: 900, theme: 'dark' as const },
  { width: 390, height: 844, theme: 'light' as const },
  { width: 390, height: 844, theme: 'dark' as const },
];

class FedAdapter implements Adapter {
  readonly agent = 'codex';
  readonly supportsPierMcp = true;
  readonly sessions = new Map<string, NativeSession>();
  readonly sent: Array<{ nativeId: string; text: string }> = [];
  readonly forked: Array<{ source: string; target: string; settings?: ReplySettings }> = [];
  readonly decisions: Array<{ nativeId: string; decision: string }> = [];
  private listeners = new Set<(c: NativeChange) => void>();

  seed(nativeId: string, cwd: string, title: string) {
    this.sessions.set(nativeId, {
      nativeId,
      title,
      cwd,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
  }

  emitUpdate(nativeId: string, nextTitle: string) {
    const s = this.sessions.get(nativeId);
    if (!s) return;
    s.title = nextTitle;
    s.updatedAt = new Date().toISOString();
    for (const fn of this.listeners) fn({ nativeId, scope: 'session' });
  }

  async observe(listener: (change: NativeChange) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  async list() {
    return [...this.sessions.values()];
  }
  async lookup(id: string) {
    const s = this.sessions.get(id);
    if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
    return s;
  }
  async read(id: string) {
    const session = await this.lookup(id);
    return {
      session,
      access: { mode: 'reply' as const },
      canReview: true,
      queueableTurnId: 'turn-live',
      messages: [
        {
          id: 'u1',
          turnId: 't1',
          role: 'user' as const,
          text: session.title,
          at: session.updatedAt,
        },
        {
          id: 'a1',
          turnId: 't1',
          role: 'assistant' as const,
          text: `Answer for ${session.nativeId}`,
          at: session.updatedAt,
        },
      ],
      turns: [{ id: 't1', status: 'completed' as const }],
    };
  }
  async permissionModes() {
    return [
      { id: 'read-only', label: 'Read Only', description: 'Inspect only' },
      { id: 'ask', label: 'Ask', description: 'Prompt before writes', isDefault: true },
    ];
  }
  async send(id: string, text: string) {
    await this.lookup(id);
    this.sent.push({ nativeId: id, text });
    return { nativeId: id, turnId: `t-send-${this.sent.length}` };
  }
  async fork(id: string, options?: { text?: string; settings?: ReplySettings }) {
    const src = await this.lookup(id);
    const target = `fork-${randomUUID().slice(0, 8)}`;
    this.seed(target, src.cwd, `Fork of ${src.title}`);
    this.forked.push({ source: id, target, settings: options?.settings });
    return { nativeId: target, turnId: 't-fork' };
  }
  async inspectApprovals() {
    return [];
  }
  async decideApproval(id: string, _approvalId: string, decision: string) {
    this.decisions.push({ nativeId: id, decision });
  }
}

async function runCli(args: string[], env: NodeJS.ProcessEnv) {
  const res = await execFileAsync(process.execPath, [cliEntry, ...args], { env });
  return { stdout: res.stdout, stderr: res.stderr };
}

async function expectClientStatus(p: Promise<unknown>, status: number) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof PierClientError, `expected PierClientError, got ${String(err)}`);
    assert.equal(err.status, status);
    return true;
  });
}

async function startNodeOrHub(opts: {
  stateDir: string;
  name: string;
  adapter?: FedAdapter;
  source?: string;
  withNode?: boolean;
  port?: number;
  withWeb?: boolean;
  withPlugins?: boolean;
}) {
  const journal = new SendJournal(opts.stateDir);
  const devices = new DevicesStore(opts.stateDir, opts.name);
  const hub = new DeviceHub(devices);
  const bindings = opts.adapter ? [{ adapter: opts.adapter, source: opts.source ?? 'src' }] : [];
  const service = new FederatedService(bindings, () => true, hub, journal);
  const node = opts.withNode ? new DeviceNode(devices, service, journal) : undefined;
  const pluginHost = opts.withPlugins ? await loadPluginHost(opts.stateDir, {}) : {};
  const app = buildServer({
    service,
    journal,
    hub,
    ...(node && { node }),
    providers: new ProviderStore(opts.stateDir, {}),
    ...(opts.withWeb && { webRoot: webDistDir }),
    ...pluginHost,
  });
  const url = await app.listen({ host: '127.0.0.1', port: opts.port ?? 0 });
  const client = new PierClient({ baseUrl: url, token: journal.token });
  return {
    app,
    url,
    port: Number(new URL(url).port),
    token: journal.token,
    devices,
    hub,
    node,
    client,
    close: async () => {
      await app.close();
      devices.close();
    },
  };
}

test(
  'E4-06 (W+D+K+R): dual-upstream multi-Hub federation, CLI pairing, policy isolation/hot-switch, upstream revoke, no cascade, restart cursor recovery, and Node redirect vs ?local=1',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e4-06-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const [wsAllowed, wsSecret, wsChild] = [
      join(root, 'ws-a'),
      join(root, 'ws-b'),
      join(root, 'ws-child'),
    ];
    for (const d of [wsAllowed, wsSecret, wsChild]) mkdirSync(d, { recursive: true });

    let hub1 = await startNodeOrHub({ stateDir: join(root, 'hub1'), name: 'Upstream Hub 1' });
    const hub2 = await startNodeOrHub({ stateDir: join(root, 'hub2'), name: 'Upstream Hub 2' });
    const localAdapter = new FedAdapter();
    localAdapter.seed('sess-a', wsAllowed, 'Allowed Workspace Session');
    localAdapter.seed('sess-b', wsSecret, 'Restricted Workspace Session');
    const localState = join(root, 'local');
    let local = await startNodeOrHub({
      stateDir: localState,
      name: 'Local Personal Hub',
      adapter: localAdapter,
      source: 'local-src',
      withNode: true,
      withWeb: true,
    });
    const childAdapter = new FedAdapter();
    childAdapter.seed('sess-child', wsChild, 'Child Private Session');
    const child = await startNodeOrHub({
      stateDir: join(root, 'child'),
      name: 'Child Collector Node',
      adapter: childAdapter,
      source: 'child-src',
      withNode: true,
      withWeb: true,
    });
    t.after(async () => {
      await child.close();
      await local.close();
      await hub2.close();
      await hub1.close();
    });

    // Pair child Node -> local Hub
    const childPair = await local.client.createDevicePairCode({ origin: local.url });
    await child.client.pairDeviceWithCode({ origin: local.url, code: childPair.code });
    await waitForCondition(
      () => local.hub.online(child.devices.id),
      'child node online on local hub',
    );

    // Pair local Hub -> hub1 via real CLI subprocess (K) with read_only_fork + workspace allowlist
    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PIER_HOST: '127.0.0.1',
      PIER_PORT: String(local.port),
      PIER_TOKEN: local.token,
      PIER_STATE_DIR: localState,
    };
    delete cliEnv.PIER_PUBLIC_CERT;
    delete cliEnv.PIER_PUBLIC_ORIGIN;
    const pair1 = await hub1.client.createDevicePairCode({ origin: hub1.url });
    const addOut = await runCli(
      [
        'uplink',
        'add',
        '--hub',
        hub1.url,
        '--pair',
        pair1.code,
        '--name',
        'Upstream-One',
        '--access',
        'read_only_fork',
        '--allow-workspace',
        wsAllowed,
        '--json',
      ],
      cliEnv,
    );
    const added1 = JSON.parse(addOut.stdout) as { id?: string; uplink?: { id: string } };
    const uplink1Id = added1.id ?? added1.uplink?.id ?? '';
    assert.ok(uplink1Id, `uplink add JSON output missing id: ${addOut.stdout}`);

    // Pair local Hub -> hub2 with isolated catalog_only policy + workspace exclusion
    const pair2 = await hub2.client.createDevicePairCode({ origin: hub2.url });
    const uplink2 = await local.client.pairUplink({
      origin: hub2.url,
      code: pair2.code,
      name: 'Upstream-Two',
      policy: { access: 'catalog_only', excludedWorkspaces: [wsSecret] },
    });
    await waitForCondition(
      () => hub1.hub.online(local.devices.id) && hub2.hub.online(local.devices.id),
      'both upstreams online',
    );

    // Local Hub preserves role:'hub' & child node; zero cascade to either upstream
    const status = await local.client.daemonStatus();
    assert.equal(status.role, 'hub');
    assert.equal(status.onlineDeviceCount, 1);
    assert.equal(status.uplinks?.length, 2);

    await waitForCondition(
      async () =>
        (await hub1.client.list()).sessions.some((s) => s.nativeId === 'sess-a') &&
        (await hub2.client.list()).sessions.some((s) => s.nativeId === 'sess-a'),
      'both upstreams received local allowed session',
    );
    const h1List = (await hub1.client.list()).sessions;
    const h2List = (await hub2.client.list()).sessions;
    assert.equal(
      h1List.some((s) => s.nativeId === 'sess-child' || s.nativeId === 'sess-b'),
      false,
    );
    assert.equal(
      h2List.some((s) => s.nativeId === 'sess-child' || s.nativeId === 'sess-b'),
      false,
    );

    // Policy isolation: hub1 can read & read-only fork, cannot send; hub2 cannot even read
    const h1SessA = h1List.find((s) => s.nativeId === 'sess-a')!;
    const h2SessA = h2List.find((s) => s.nativeId === 'sess-a')!;
    assert.equal((await hub1.client.read(h1SessA.id)).session.nativeId, 'sess-a');
    assert.ok((await hub1.client.fork(h1SessA.id, randomUUID(), { text: 'safe fork' })).sessionId);
    await expectClientStatus(hub1.client.send(h1SessA.id, 'blocked', randomUUID()), 403);
    await expectClientStatus(hub2.client.read(h2SessA.id), 403);

    // Hot-switch policy on hub1 via CLI to full -> hub1 send succeeds while hub2 stays catalog_only
    await runCli(['uplink', 'update', uplink1Id, '--access', 'full', '--json'], cliEnv);
    await hub1.client.send(h1SessA.id, 'allowed-after-policy-switch', randomUUID());
    assert.equal(localAdapter.sent.at(-1)?.text, 'allowed-after-policy-switch');
    await expectClientStatus(hub2.client.read(h2SessA.id), 403);

    // Revoke upstream hub2 -> hub1, local Hub, and child Node remain unaffected
    await local.client.deleteUplink(uplink2.id);
    await waitForCondition(
      () => !hub2.hub.online(local.devices.id),
      'hub2 disconnected after revoke',
    );
    assert.equal(hub1.hub.online(local.devices.id), true);
    assert.equal(local.hub.online(child.devices.id), true);
    assert.equal((await local.client.listUplinks()).length, 1);

    // Advance event stream cursor, restart local Hub + reconnect hub1 (R), verify cursor & live sync recovery
    localAdapter.emitUpdate('sess-a', 'Updated Before Restart');
    await waitForCondition(
      async () =>
        (await hub1.client.list()).sessions.some((s) => s.title === 'Updated Before Restart'),
      'hub1 saw pre-restart update',
    );
    const localPort = local.port;
    const hub1Port = hub1.port;
    await local.close();
    await hub1.close();
    hub1 = await startNodeOrHub({
      stateDir: join(root, 'hub1'),
      name: 'Upstream Hub 1',
      port: hub1Port,
    });
    local = await startNodeOrHub({
      stateDir: localState,
      name: 'Local Personal Hub',
      adapter: localAdapter,
      source: 'local-src',
      withNode: true,
      port: localPort,
      withWeb: true,
    });
    await waitForCondition(
      () => hub1.hub.online(local.devices.id),
      'uplink reconnected after restart',
    );
    await waitForCondition(
      () => local.hub.online(child.devices.id),
      'child reconnected after restart',
    );
    localAdapter.emitUpdate('sess-a', 'Updated After Restart');
    await waitForCondition(
      async () =>
        (await hub1.client.list()).sessions.some((s) => s.title === 'Updated After Restart'),
      'hub1 received post-restart update via resumed cursor',
    );

    // Web UI (W): child Node ?local=1 stays local across 4 quadrants; without ?local=1 auto-redirects to local Hub
    const browser: Browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    for (const q of QUADRANTS) {
      const ctx = await browser.newContext({ viewport: { width: q.width, height: q.height } });
      await ctx.addInitScript(
        (m: string) => window.localStorage.setItem('ai-pier.theme', m),
        q.theme,
      );
      const page: Page = await ctx.newPage();
      const errs: string[] = [];
      page.on('pageerror', (e) => errs.push(e.message));
      await page.goto(`${child.url}/?local=1#token=${encodeURIComponent(child.token)}`);
      await page.getByTestId('node-ops-card').waitFor({ state: 'visible', timeout: 10_000 });
      await delay(1_800);
      assert.equal(
        new URL(page.url()).origin,
        new URL(child.url).origin,
        '?local=1 must stay on node',
      );
      await assertNoHorizontalOverflow(page, `e4-06-local1-${q.width}-${q.theme}`);
      assert.deepEqual(errs, []);
      await ctx.close();
    }

    // Auto-redirect without ?local=1 navigates child Node -> local Hub cleanly
    const redirCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const redirPage = await redirCtx.newPage();
    await redirPage.goto(`${child.url}/#token=${encodeURIComponent(child.token)}`);
    await redirPage.waitForURL((u) => u.origin === new URL(local.url).origin, { timeout: 10_000 });
    await redirCtx.close();

    // Local Hub itself renders normal Hub UI (never NodeRedirectView) even with active upstream uplink
    const hubCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const hubPage = await hubCtx.newPage();
    await hubPage.goto(`${local.url}/#token=${encodeURIComponent(local.token)}`);
    await hubPage.getByText('Updated After Restart').first().waitFor({ timeout: 15_000 });
    assert.equal(await hubPage.getByTestId('node-redirect-view').count(), 0);
    await hubCtx.close();
  },
);

test(
  'E4-07 (W+H+D): read-only single-session share blocks send/fork/queue/approvals/admin + all 15 official plugins with 403 & zero side effects, revokes immediately, plus reply-mode positive flow',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e4-07-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const projectDir = join(root, 'repo');
    await initJourneyGitWorkspace(projectDir);

    const hubState = join(root, 'hub-state');
    mkdirSync(hubState, { recursive: true, mode: 0o700 });
    await writeFile(
      join(hubState, 'plugins.json'),
      JSON.stringify(buildAllOfficialPluginManifest(repoRoot), null, 2),
      'utf8',
    );

    const hubAdapter = new FedAdapter();
    hubAdapter.seed('alpha-sess', projectDir, 'Alpha Shared Session');
    hubAdapter.seed('beta-sess', projectDir, 'Beta Private Session');
    const hub = await startNodeOrHub({
      stateDir: hubState,
      name: 'Share Host Hub',
      adapter: hubAdapter,
      source: 'codex.hub',
      withWeb: true,
      withPlugins: true,
    });

    const nodeAdapter = new FedAdapter();
    nodeAdapter.seed('remote-sess', projectDir, 'Remote Node Shared Session');
    const devNode = await startNodeOrHub({
      stateDir: join(root, 'node-state'),
      name: 'Share Remote Node',
      adapter: nodeAdapter,
      source: 'codex.node',
      withNode: true,
    });
    t.after(async () => {
      await devNode.close();
      await hub.close();
    });

    const pair = await hub.client.createDevicePairCode({ origin: hub.url });
    await devNode.client.pairDeviceWithCode({ origin: hub.url, code: pair.code });
    await waitForCondition(() => hub.hub.online(devNode.devices.id), 'remote node online');

    let alphaId = '';
    let betaId = '';
    let remoteId = '';
    await waitForCondition(async () => {
      const sessions = (await hub.client.list()).sessions;
      alphaId = sessions.find((s) => s.nativeId === 'alpha-sess')?.id ?? '';
      betaId = sessions.find((s) => s.nativeId === 'beta-sess')?.id ?? '';
      remoteId = sessions.find((s) => s.nativeId === 'remote-sess')?.id ?? '';
      return Boolean(alphaId && betaId && remoteId);
    }, 'hub discovered local + remote sessions');

    // Create read-only share on alpha-sess
    const roShare = await hub.client.createSessionShare(alphaId, {
      password: 'e4-ro-password',
      mode: 'read-only',
      ttlHours: 12,
    });
    const anon = new PierClient({ baseUrl: hub.url });
    const roAuth = await anon.loginShare(roShare.id, 'e4-ro-password');
    assert.equal(roAuth.mode, 'read-only');
    const roGuest = new PierClient({ baseUrl: hub.url, token: roAuth.token });

    // Positive read on shared session (sanitized, read-only)
    const detail = await roGuest.read(alphaId);
    assert.equal(detail.session.title, 'Alpha Shared Session');
    assert.equal(detail.access.mode, 'read-only');

    // Web UI (W) 4-quadrant guest view: password unlock, content visible, no private leak, no reply composer
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    for (const q of QUADRANTS) {
      const ctx = await browser.newContext({ viewport: { width: q.width, height: q.height } });
      await ctx.addInitScript(
        (m: string) => window.localStorage.setItem('ai-pier.theme', m),
        q.theme,
      );
      const page = await ctx.newPage();
      const errs: string[] = [];
      page.on('pageerror', (e) => errs.push(e.message));
      await page.goto(`${hub.url}/#share=${encodeURIComponent(roShare.id)}`);
      const pwInput = page.locator('input[type="password"]');
      await pwInput.waitFor({ state: 'visible', timeout: 10_000 });
      await pwInput.fill('e4-ro-password');
      await page.locator('button[type="submit"]').click();
      await page.getByText('Answer for alpha-sess').waitFor({ state: 'visible', timeout: 15_000 });
      assert.equal((await page.content()).includes('Beta Private Session'), false);
      assert.equal(await page.getByTestId('composer-input').count(), 0);
      await assertNoHorizontalOverflow(page, `e4-07-ro-${q.width}-${q.theme}`);
      assert.deepEqual(errs, []);
      await ctx.close();
    }

    // Exhaustive 403 matrix: core mutations, queue, approvals, admin, cross-session, and ALL 15 official plugins
    await expectClientStatus(roGuest.send(alphaId, 'blocked', randomUUID()), 403);
    await expectClientStatus(roGuest.fork(alphaId, randomUUID(), { text: 'blocked' }), 403);
    await expectClientStatus(roGuest.read(betaId), 403);
    await expectClientStatus(roGuest.read(remoteId), 403);
    await expectClientStatus(roGuest.list(), 403);
    await expectClientStatus(roGuest.approvals(alphaId), 403);
    await expectClientStatus(roGuest.listSessionShares(alphaId), 403);

    const rawRestricted: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: `/api/sessions/${encodeURIComponent(alphaId)}/queue` },
      { method: 'DELETE', path: `/api/sessions/${encodeURIComponent(alphaId)}/queue/q-1` },
      { method: 'POST', path: `/api/sessions/${encodeURIComponent(alphaId)}/queue/q-1/send-now` },
      {
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(alphaId)}/messages`,
        body: { text: 'blocked queue', requestId: randomUUID(), delivery: 'queue' },
      },
      {
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(alphaId)}/approvals/decision`,
        body: { approvalId: 'a1', decision: 'approve' },
      },
      { method: 'GET', path: '/api/plugin-management' },
      { method: 'POST', path: '/api/plugin-management/matters/install' },
      { method: 'GET', path: '/api/devices' },
      { method: 'GET', path: '/api/devices/uplinks' },
      {
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent(alphaId)}/shares`,
        body: { password: 'x', mode: 'reply' },
      },
    ];
    for (const r of rawRestricted) {
      const res = await fetch(`${hub.url}${r.path}`, {
        method: r.method,
        headers: {
          authorization: `Bearer ${roAuth.token}`,
          ...(r.body ? { 'content-type': 'application/json' } : {}),
        },
        ...(r.body ? { body: JSON.stringify(r.body) } : {}),
      });
      await res.arrayBuffer();
      assert.equal(res.status, 403, `expected 403 for ${r.method} ${r.path}, got ${res.status}`);
    }

    const plugin403Ids = await runAllPluginsShare403Matrix(hub.url, roAuth.token, alphaId);
    assert.equal(
      new Set(plugin403Ids).size,
      15,
      'all 15 official plugins must return 403 to guest',
    );

    // Assert zero side effects
    assert.equal(hubAdapter.sent.length, 0);
    assert.equal(hubAdapter.forked.length, 0);
    assert.equal(hubAdapter.decisions.length, 0);
    assert.equal(existsSync(join(projectDir, 'guest-blocked.txt')), false);
    const matters = (await hub.client.requestJson<{ matters: unknown[] }>('/api/matters/workspace'))
      .matters;
    assert.equal(matters.length, 0);
    const cronJobs = (await hub.client.requestJson<{ jobs: unknown[] }>('/api/plugins/cron/jobs'))
      .jobs;
    assert.equal(cronJobs.length, 0);

    // Revoke share -> shareStatus returns 404 & existing guest token immediately rejected
    await hub.client.revokeSessionShare(alphaId, roShare.id);
    await expectClientStatus(anon.shareStatus(roShare.id), 404);
    await assert.rejects(
      () => roGuest.read(alphaId),
      (err: unknown) => {
        assert.ok(err instanceof PierClientError && (err.status === 401 || err.status === 403));
        return true;
      },
    );

    // Positive reply-allowed share on remote node session (D): guest reads & replies, still blocked from beta + 15 plugins
    const replyShare = await hub.client.createSessionShare(remoteId, {
      password: 'e4-reply-password',
      mode: 'reply',
      ttlHours: 12,
    });
    const replyAuth = await anon.loginShare(replyShare.id, 'e4-reply-password');
    assert.equal(replyAuth.mode, 'reply');
    const replyGuest = new PierClient({ baseUrl: hub.url, token: replyAuth.token });
    assert.equal((await replyGuest.read(remoteId)).access.mode, 'reply');
    await replyGuest.send(remoteId, 'Legitimate guest reply on remote session', randomUUID());
    assert.equal(nodeAdapter.sent.length, 1);
    assert.equal(nodeAdapter.sent[0]?.text, 'Legitimate guest reply on remote session');
    await expectClientStatus(replyGuest.read(betaId), 403);
    assert.equal(
      (await runAllPluginsShare403Matrix(hub.url, replyAuth.token, remoteId)).length,
      15,
    );
  },
);
