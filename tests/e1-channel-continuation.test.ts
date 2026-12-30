import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Browser, type Page, type Request } from 'playwright';
import {
  PierError,
  sessionMentionLimits,
  type Adapter,
  type NativeSession,
  type ReplyImage,
  type ReplySettings,
  type SessionMention,
  type SessionTurnFailure,
} from '../packages/core/src/index.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const QUADRANTS = [
  { name: 'desktop-light', width: 1440, height: 900, theme: 'light' as const },
  { name: 'desktop-dark', width: 1440, height: 900, theme: 'dark' as const },
  { name: 'mobile-light', width: 390, height: 844, theme: 'light' as const },
  { name: 'mobile-dark', width: 390, height: 844, theme: 'dark' as const },
];
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for Hub/DeviceNode condition');
}

async function openTrackedPage(browser: Browser, q: (typeof QUADRANTS)[number], token: string) {
  const context = await browser.newContext({
    viewport: { width: q.width, height: q.height },
    colorScheme: q.theme,
    locale: 'zh-CN',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror:${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('Failed to load resource:')) {
      errors.push(`console:${msg.text()}`);
    }
  });
  await page.addInitScript(
    ({ tok, theme }) => {
      sessionStorage.setItem('ai-pier.token', tok);
      localStorage.setItem('ai-pier.theme', theme);
    },
    { tok: token, theme: q.theme },
  );
  return { context, page, errors };
}

async function assertCleanLayout(page: Page, label: string, errors: string[]) {
  const m = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  assert.ok(m.sw <= m.cw + 1, `${label}: horizontal overflow ${m.sw} > ${m.cw}`);
  assert.deepEqual(errors, [], `${label}: unexpected console/page errors`);
}

function isSessionCreateRequest(r: Request): boolean {
  if (r.method() !== 'POST') return false;
  if (r.url().endsWith('/api/sessions')) return true;
  if (!r.url().endsWith('/api/agent-tools')) return false;
  const body = r.postDataJSON() as { tool?: string } | null;
  return body?.tool === 'workspace_session_create';
}

function extractCreateBody<T>(r: Request): T {
  const raw = r.postDataJSON() as { args?: T } & T;
  return r.url().endsWith('/api/agent-tools') ? (raw.args as T) : raw;
}

async function gotoSession(
  page: Page,
  address: string,
  sessionId: string,
  expectedMessage: string,
) {
  await page.goto(`${address}/#session=${encodeURIComponent(sessionId)}`);
  await page.waitForFunction(
    (snippet) => (document.body.textContent ?? '').includes(snippet),
    expectedMessage,
    { timeout: 15_000 },
  );
}

interface RecCreate {
  agent: string;
  cwd: string;
  text: string;
  images: readonly ReplyImage[];
  settings?: ReplySettings;
  requestId?: string;
}
interface RecFork {
  agent: string;
  sourceId: string;
  text?: string;
  images: readonly ReplyImage[];
  settings?: ReplySettings;
  requestId?: string;
}

async function createE1ContinuationFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-e1-continuation-'));
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  const workDir = join(root, 'work');
  const boundDir = join(root, 'bound-project');
  for (const d of [hubDir, nodeDir]) {
    await mkdir(d, { recursive: true, mode: 0o700 });
    await chmod(d, 0o700);
  }
  await mkdir(workDir, { recursive: true });
  await mkdir(boundDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const localCreates: RecCreate[] = [];
  const remoteCreates: RecCreate[] = [];
  const localForks: RecFork[] = [];
  const remoteForks: RecFork[] = [];
  let failNextLocalClaudeFork = false;

  const titleCases: Record<string, string> = {
    'len-119': '中'.repeat(59) + 'A'.repeat(60),
    'len-120': '文'.repeat(60) + 'B'.repeat(60),
    'len-121-emoji': '中'.repeat(119) + '🚀',
    'len-1000-mixed': `第一行\n第二行|${'测Test🚀'.repeat(180)}`,
  };
  assert.equal(titleCases['len-119']!.length, 119);
  assert.equal(titleCases['len-120']!.length, 120);
  assert.equal(titleCases['len-121-emoji']!.length, 121);
  assert.ok(titleCases['len-1000-mixed']!.length >= 1000);

  const localCodex = new Map<string, NativeSession>();
  const localClaude = new Map<string, NativeSession>();
  const remoteCodex = new Map<string, NativeSession>();
  const remoteClaude = new Map<string, NativeSession>();
  const failures = new Map<string, SessionTurnFailure>();
  const messages = new Map<
    string,
    Array<{ id: string; role: 'user' | 'assistant'; text: string }>
  >();

  const seed = (
    map: Map<string, NativeSession>,
    nativeId: string,
    title: string,
    state: 'idle' | 'failed',
    msgs: Array<{ id: string; role: 'user' | 'assistant'; text: string }>,
    failure?: SessionTurnFailure,
  ) => {
    map.set(nativeId, {
      nativeId,
      title,
      cwd: workDir,
      updatedAt: '2026-12-30T01:00:00.000Z',
      activity: { state },
    });
    messages.set(nativeId, msgs);
    if (failure) failures.set(nativeId, failure);
  };

  for (const [key, title] of Object.entries(titleCases)) {
    seed(
      localCodex,
      `local-fail-${key}`,
      title,
      'failed',
      [
        { id: 'u1', role: 'user', text: `Failed request for ${key}` },
        { id: 'a1', role: 'assistant', text: `Partial progress for ${key}` },
      ],
      { kind: 'quota_exhausted', detail: `Quota reached for ${key}`, retryable: false },
    );
    seed(
      remoteCodex,
      `remote-fail-${key}`,
      title,
      'failed',
      [
        { id: 'u1', role: 'user', text: `Remote request for ${key}` },
        { id: 'a1', role: 'assistant', text: `Remote progress for ${key}` },
      ],
      { kind: 'rate_limited', detail: `Rate limit on ${key}`, retryable: true },
    );
  }
  seed(localCodex, 'codex-src', 'Codex Fork Source', 'idle', [
    { id: 'u1', role: 'user', text: 'Analyze module A' },
    { id: 'a1', role: 'assistant', text: 'Completed analysis of module A.' },
  ]);
  seed(localClaude, 'claude-src', 'Claude Fork Source', 'idle', [
    { id: 'u1', role: 'user', text: 'Draft migration checklist' },
    { id: 'a1', role: 'assistant', text: 'Checklist step 1 verified.' },
  ]);
  seed(localClaude, 'claude-other', 'Mention Target Ref', 'idle', [
    { id: 'u1', role: 'user', text: 'Spec notes' },
    { id: 'a1', role: 'assistant', text: 'Reference artifact summary.' },
  ]);
  seed(remoteClaude, 'remote-claude-src', 'Remote Composer Fork Source', 'idle', [
    { id: 'u1', role: 'user', text: 'Remote draft prompt' },
    { id: 'a1', role: 'assistant', text: 'Remote assistant context.' },
  ]);

  const makeAdapter = (opts: {
    agent: 'codex' | 'claude';
    sessions: Map<string, NativeSession>;
    creates: RecCreate[];
    forks: RecFork[];
    forkRequiresPrompt: boolean;
    boundCwd?: string;
    wireApi: 'openai-responses' | 'anthropic-messages';
    isLocalClaude?: boolean;
  }): Adapter => ({
    agent: opts.agent,
    supportsImageInput: true,
    supportsPierMcp: true,
    forkRequiresPrompt: opts.forkRequiresPrompt,
    supportedWireApis: [opts.wireApi],
    ...(opts.boundCwd && { boundCwd: opts.boundCwd }),
    list: async () => [...opts.sessions.values()],
    lookup: async (id) => {
      const s = opts.sessions.get(id);
      if (!s) throw new PierError('session_not_found', 'Session missing', 404);
      return s;
    },
    read: async (id) => {
      const s = opts.sessions.get(id);
      if (!s) throw new PierError('session_not_found', 'Session missing', 404);
      const failure = failures.get(id);
      return {
        session: s,
        ...(failure && { lastFailure: failure }),
        messages: messages.get(id) ?? [],
        access: { mode: 'reply' },
        acceptsImages: true,
        canConfigureReply: true,
        canFork: true,
        forkRequiresPrompt: opts.forkRequiresPrompt,
      };
    },
    createModels: async () => ({
      controls: { model: true, effort: false },
      current: { model: `${opts.agent}-default` },
      models: [
        {
          id: `${opts.agent}-default`,
          name: `${opts.agent} Default`,
          isDefault: true,
          efforts: [],
        },
      ],
    }),
    replyModels: async () => ({
      controls: { model: true, effort: false },
      current: { model: `${opts.agent}-default` },
      models: [
        {
          id: `${opts.agent}-default`,
          name: `${opts.agent} Default`,
          isDefault: true,
          efforts: [],
        },
      ],
    }),
    permissionModes: async () => [
      { id: 'ask-user', label: 'Ask', description: 'Ask', isDefault: true },
    ],
    create: async (cwd, text, images = [], settings, creation) => {
      opts.creates.push({
        agent: opts.agent,
        cwd,
        text,
        images,
        settings,
        requestId: creation?.requestId,
      });
      const nativeId = `${opts.agent}-created-${opts.creates.length}`;
      opts.sessions.set(nativeId, {
        nativeId,
        title: text.slice(0, 48),
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      messages.set(nativeId, [{ id: 'u1', role: 'user', text }]);
      return { nativeId, turnId: `turn-c-${opts.creates.length}` };
    },
    send: async (id) => ({ nativeId: id, turnId: 'turn-s' }),
    fork: async (sourceId, forkOptions) => {
      if (opts.isLocalClaude && failNextLocalClaudeFork) {
        failNextLocalClaudeFork = false;
        throw new PierError(
          'reply_settings_unavailable',
          'Simulated pre-delivery fork failure',
          409,
        );
      }
      if (opts.forkRequiresPrompt && !forkOptions.text?.trim() && !forkOptions.images?.length) {
        throw new PierError('invalid_request', 'Fork requires a non-empty prompt.', 400);
      }
      opts.forks.push({
        agent: opts.agent,
        sourceId,
        text: forkOptions.text,
        images: forkOptions.images ?? [],
        settings: forkOptions.settings,
        requestId: forkOptions.requestId,
      });
      const nativeId = `${opts.agent}-fork-${opts.forks.length}`;
      const src = opts.sessions.get(sourceId)!;
      opts.sessions.set(nativeId, {
        nativeId,
        title: forkOptions.text?.trim().slice(0, 48) || src.title,
        cwd: src.cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      const base = [...(messages.get(sourceId) ?? [])];
      if (forkOptions.text?.trim())
        base.push({ id: `u-f-${opts.forks.length}`, role: 'user', text: forkOptions.text });
      messages.set(nativeId, base);
      return {
        nativeId,
        ...(forkOptions.text?.trim() ? { turnId: `turn-f-${opts.forks.length}` } : {}),
      };
    },
  });

  const hubJournal = new SendJournal(hubDir);
  const hubStore = new DevicesStore(hubDir, 'Hub');
  const hub = new DeviceHub(hubStore);
  const hubProviders = new ProviderStore(join(hubDir, 'providers'), {});
  hubProviders.registerExtension('e1-ext', {
    providers: [
      {
        id: 'proxy-codex',
        label: 'Proxy Codex',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:19811/v1',
        defaultModel: 'proxy-codex-m1',
        agents: ['codex'],
        listModels: async () => [{ id: 'proxy-codex-m1', name: 'Proxy Codex M1', efforts: [] }],
      },
      {
        id: 'proxy-claude',
        label: 'Proxy Claude',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19812/v1',
        defaultModel: 'proxy-claude-m1',
        agents: ['claude'],
        listModels: async () => [{ id: 'proxy-claude-m1', name: 'Proxy Claude M1', efforts: [] }],
      },
    ],
  });
  const hubService = new FederatedService(
    [
      {
        adapter: makeAdapter({
          agent: 'codex',
          sessions: localCodex,
          creates: localCreates,
          forks: localForks,
          forkRequiresPrompt: false,
          boundCwd: boundDir,
          wireApi: 'openai-responses',
        }),
        source: join(hubDir, 'src-codex'),
        label: 'Codex',
      },
      {
        adapter: makeAdapter({
          agent: 'claude',
          sessions: localClaude,
          creates: localCreates,
          forks: localForks,
          forkRequiresPrompt: true,
          wireApi: 'anthropic-messages',
          isLocalClaude: true,
        }),
        source: join(hubDir, 'src-claude'),
        label: 'Claude',
      },
    ],
    () => true,
    hub,
    hubJournal,
  );
  const hubNode = new DeviceNode(hubStore, hubService, hubJournal, hubProviders);
  const hubServer = buildServer({
    service: hubService,
    journal: hubJournal,
    providers: hubProviders,
    hub,
    node: hubNode,
    webRoot: resolve('apps/web/dist'),
  });
  const address = await hubServer.listen({ host: '127.0.0.1', port: 0 });
  await hubNode.start();

  const nodeJournal = new SendJournal(nodeDir);
  const nodeStore = new DevicesStore(nodeDir, 'RemoteNode');
  const nodeHub = new DeviceHub(nodeStore);
  const nodeProviders = new ProviderStore(join(nodeDir, 'providers'), {});
  nodeProviders.registerExtension('e1-node-ext', {
    providers: [
      {
        id: 'proxy-claude',
        label: 'Proxy Claude',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:19813/v1',
        defaultModel: 'proxy-claude-m1',
        agents: ['claude'],
        listModels: async () => [{ id: 'proxy-claude-m1', name: 'Proxy Claude M1', efforts: [] }],
      },
    ],
  });
  const nodeService = new FederatedService(
    [
      {
        adapter: makeAdapter({
          agent: 'codex',
          sessions: remoteCodex,
          creates: remoteCreates,
          forks: remoteForks,
          forkRequiresPrompt: false,
          boundCwd: boundDir,
          wireApi: 'openai-responses',
        }),
        source: join(nodeDir, 'src-codex'),
        label: 'Codex',
      },
      {
        adapter: makeAdapter({
          agent: 'claude',
          sessions: remoteClaude,
          creates: remoteCreates,
          forks: remoteForks,
          forkRequiresPrompt: true,
          wireApi: 'anthropic-messages',
        }),
        source: join(nodeDir, 'src-claude'),
        label: 'Claude',
      },
    ],
    () => true,
    nodeHub,
    nodeJournal,
  );
  const nodeClient = new DeviceNode(nodeStore, nodeService, nodeJournal, nodeProviders);
  const nodeServer = buildServer({
    service: nodeService,
    journal: nodeJournal,
    providers: nodeProviders,
    hub: nodeHub,
    node: nodeClient,
  });
  const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
  await nodeClient.start();

  t.after(async () => {
    await nodeClient.close();
    await hubNode.close();
    await nodeServer.close();
    await hubServer.close();
    nodeJournal.close();
    hubJournal.close();
    nodeStore.close();
    hubStore.close();
    await nodeProviders.close();
    await hubProviders.close();
  });

  const client = new PierClient({ baseUrl: address, token: hubJournal.token });
  const nodeApi = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });
  const { link } = await client.deviceInvitation(address);
  await nodeApi.joinDevice(link);
  const remoteDeviceId = nodeStore.id;
  await waitFor(() => hub.online(remoteDeviceId));
  await waitFor(async () => {
    const listed = (await client.list()).sessions;
    return (
      listed.some((s) => s.nativeId === 'remote-fail-len-121-emoji') &&
      listed.some((s) => s.nativeId === 'remote-claude-src')
    );
  });
  const all = (await client.list()).sessions;
  const byNative = (nativeId: string) => {
    const found = all.find((s) => s.nativeId === nativeId);
    assert.ok(found, `missing session ${nativeId}`);
    return found;
  };
  return {
    address,
    token: hubJournal.token,
    client,
    workDir,
    boundDir,
    remoteDeviceId,
    titleKeys: Object.keys(titleCases),
    byNative,
    localCreates,
    remoteCreates,
    localForks,
    remoteForks,
    messages,
    setFailNextLocalClaudeFork: (v: boolean) => {
      failNextLocalClaudeFork = v;
    },
  };
}

test(
  'E1-01: Continue from failure banner handles 119/120/121(emoji)/1000 titles across local & remote devices and 4 quadrants, and rejects >120 direct mentions with 400',
  { timeout: 120_000 },
  async (t) => {
    const fx = await createE1ContinuationFixture(t);
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    for (let idx = 0; idx < fx.titleKeys.length; idx += 1) {
      const key = fx.titleKeys[idx]!;
      const quadrant = QUADRANTS[idx % QUADRANTS.length]!;
      for (const target of ['local', 'remote'] as const) {
        const source = fx.byNative(`${target}-fail-${key}`);
        const { context, page, errors } = await openTrackedPage(browser, quadrant, fx.token);
        await page.goto(`${fx.address}/#session=${encodeURIComponent(source.id)}`);
        const continueBtn = page.locator('[data-testid$="-continue-new-chat"]').first();
        await continueBtn.waitFor({ state: 'visible', timeout: 15_000 });
        await continueBtn.click();
        const dialog = page.getByTestId('continue-session-dialog');
        await dialog.waitFor({ state: 'visible', timeout: 10_000 });
        await assertCleanLayout(page, `E1-01-${target}-${key}-${quadrant.name}`, errors);

        const beforeCreates =
          target === 'remote' ? fx.remoteCreates.length : fx.localCreates.length;
        const [req, res] = await Promise.all([
          page.waitForRequest((r) => isSessionCreateRequest(r)),
          page.waitForResponse((r) => isSessionCreateRequest(r.request())),
          dialog.getByTestId('continue-confirm-btn').click(),
        ]);
        assert.equal(res.status(), 200, `${target}/${key}: expected 200`);
        const body = extractCreateBody<{
          requestId: string;
          sourceSessionId?: string;
          mentions?: SessionMention[];
        }>(req);
        const receipt = (await res.json()) as { sessionId: string };
        assert.equal(body.sourceSessionId, source.id);
        assert.equal(body.mentions?.length, 1);
        const mention = body.mentions![0]!;
        assert.equal(mention.sessionId, source.id);
        assert.ok(mention.title && mention.title.length <= sessionMentionLimits.titleChars);
        assert.equal(hasLoneSurrogate(mention.title), false, `lone surrogate in ${key}`);
        if (key === 'len-121-emoji') assert.equal(mention.title.length, 119);
        const afterCreates = target === 'remote' ? fx.remoteCreates.length : fx.localCreates.length;
        assert.equal(afterCreates, beforeCreates + 1, 'must create exactly once');
        assert.equal(
          (target === 'remote' ? fx.remoteCreates : fx.localCreates).at(-1)!.requestId,
          body.requestId,
        );
        assert.ok(receipt.sessionId);
        await dialog.waitFor({ state: 'hidden', timeout: 10_000 });
        await context.close();
      }
    }

    // Negative: direct submission with 121 UTF-16 code units in mention.title MUST return 400 with 0 creations
    const overTitle = 'x'.repeat(121);
    const localBefore = fx.localCreates.length;
    const localResp = await fetch(`${fx.address}/api/sessions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${fx.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'codex',
        cwd: fx.workDir,
        text: 'Overlong local',
        requestId: randomUUID(),
        mentions: [{ sessionId: fx.byNative('local-fail-len-119').id, title: overTitle }],
      }),
    });
    assert.equal(localResp.status, 400);
    assert.equal(fx.localCreates.length, localBefore);

    const remoteBefore = fx.remoteCreates.length;
    const remoteResp = await fetch(`${fx.address}/api/agent-tools`, {
      method: 'POST',
      headers: { authorization: `Bearer ${fx.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        tool: 'workspace_session_create',
        args: {
          deviceId: fx.remoteDeviceId,
          agent: 'codex',
          cwd: fx.workDir,
          text: 'Overlong remote',
          requestId: randomUUID(),
          mentions: [{ sessionId: fx.byNative('remote-fail-len-119').id, title: overTitle }],
        },
      }),
    });
    assert.equal(remoteResp.status, 400);
    assert.equal(fx.remoteCreates.length, remoteBefore);
  },
);

test(
  'E1-02: Fork empty, whitespace-only, normal text, prompt-required guard, and cross-runtime single handoff',
  { timeout: 90_000 },
  async (t) => {
    const fx = await createE1ContinuationFixture(t);
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    const codexSrc = fx.byNative('codex-src');
    const claudeSrc = fx.byNative('claude-src');
    const codexOrigCount = fx.messages.get('codex-src')!.length;
    const claudeOrigCount = fx.messages.get('claude-src')!.length;

    const { context, page, errors } = await openTrackedPage(browser, QUADRANTS[0]!, fx.token);
    for (const input of ['', '   \n\t  ', 'Run post-fork audit']) {
      await gotoSession(page, fx.address, codexSrc.id, 'Analyze module A');
      await page.getByTestId('composer-exec-trigger').click();
      await page.getByTestId('provider-option-proxy-codex').click();
      const dialog = page.getByTestId('fork-provider-dialog');
      await dialog.waitFor({ state: 'visible' });
      await dialog.getByTestId('fork-prompt-input').fill(input);
      const confirmBtn = dialog.getByTestId('fork-confirm-btn');
      assert.equal(await confirmBtn.isDisabled(), false);
      const beforeForks = fx.localForks.length;
      const [req, res] = await Promise.all([
        page.waitForRequest((r) => r.url().includes('/fork') && r.method() === 'POST'),
        page.waitForResponse((r) => r.url().includes('/fork') && r.request().method() === 'POST'),
        confirmBtn.click(),
      ]);
      assert.equal(res.status(), 200);
      const receipt = (await res.json()) as { sessionId: string; turnId?: string };
      const body = req.postDataJSON() as { requestId: string; text?: string };
      assert.equal(fx.localForks.length, beforeForks + 1);
      const last = fx.localForks.at(-1)!;
      assert.equal(last.requestId, body.requestId);
      if (input.trim()) {
        assert.equal(last.text, 'Run post-fork audit');
        assert.ok(receipt.turnId);
      } else {
        assert.equal(last.text, undefined);
        assert.equal(receipt.turnId, undefined);
      }
      await dialog.waitFor({ state: 'hidden' });
    }
    assert.equal(fx.messages.get('codex-src')!.length, codexOrigCount);

    await gotoSession(page, fx.address, claudeSrc.id, 'Draft migration checklist');
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('provider-option-proxy-claude').click();
    const claudeDialog = page.getByTestId('fork-provider-dialog');
    await claudeDialog.waitFor({ state: 'visible' });
    assert.equal(await claudeDialog.getByTestId('fork-confirm-btn').isDisabled(), true);
    await claudeDialog.getByTestId('fork-prompt-input').fill('   \n\t ');
    assert.equal(await claudeDialog.getByTestId('fork-confirm-btn').isDisabled(), true);
    await claudeDialog.getByTestId('fork-prompt-input').fill('Continue on Claude proxy');
    assert.equal(await claudeDialog.getByTestId('fork-confirm-btn').isDisabled(), false);
    await page.keyboard.press('Escape');
    await claudeDialog.waitFor({ state: 'hidden' });

    const beforeBadFork = fx.localForks.length;
    await assert.rejects(
      () =>
        fx.client.fork(claudeSrc.id, randomUUID(), {
          text: '   \n\t ',
          settings: { provider: 'proxy-claude' },
        }),
      (err: unknown) =>
        err instanceof PierClientError && (err.status === 400 || err.status === 409),
    );
    assert.equal(fx.localForks.length, beforeBadFork);

    const beforeCross = fx.localCreates.length;
    const crossReceipt = await fx.client.fork(claudeSrc.id, randomUUID(), {
      agent: 'codex',
      settings: { provider: 'native' },
    });
    assert.ok(crossReceipt.sessionId && crossReceipt.sessionId !== claudeSrc.id);
    assert.equal(fx.localCreates.length, beforeCross + 1);
    const handoff = fx.localCreates.at(-1)!;
    assert.equal(handoff.agent, 'codex');
    assert.equal(handoff.cwd, fx.boundDir);
    assert.ok(
      handoff.text.includes(claudeSrc.id) && handoff.text.includes('Checklist step 1 verified.'),
    );
    assert.equal(fx.messages.get('claude-src')!.length, claudeOrigCount);

    await assertCleanLayout(page, 'E1-02', errors);
    await context.close();
  },
);

test(
  'E1-03: Composer Fork carries real image, file attachment, mention, multiline text & aligned cwd; failure retains draft; success clears only target draft; Continue keeps summary-only contract',
  { timeout: 120_000 },
  async (t) => {
    const fx = await createE1ContinuationFixture(t);
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());

    const claudeSrc = fx.byNative('claude-src');
    const otherSession = fx.byNative('claude-other');
    const { context, page, errors } = await openTrackedPage(browser, QUADRANTS[0]!, fx.token);
    // Seed another session's draft via real Composer UI to verify cross-session draft isolation
    await gotoSession(page, fx.address, otherSession.id, 'Spec notes');
    await page.getByTestId('reply-input').click();
    await page.keyboard.type('Keep session B draft intact');

    await gotoSession(page, fx.address, claudeSrc.id, 'Draft migration checklist');
    const replyInput = page.getByTestId('reply-input');
    await replyInput.waitFor({ state: 'visible', timeout: 15_000 });

    // Prepare image + file attachment + @mention + multiline text in Composer BEFORE opening Fork dialog
    await page
      .locator('input[type="file"]')
      .first()
      .setInputFiles([
        { name: 'shot.png', mimeType: 'image/png', buffer: ONE_PIXEL_PNG },
        {
          name: 'notes.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('Attachment content line A'),
        },
      ]);
    await page.waitForFunction(() => (document.body.textContent ?? '').includes('notes.txt'));
    await page.waitForFunction(() => !(document.body.textContent ?? '').includes('上传中'));
    await page.getByTestId('compose-mention-btn').click();
    const mentionPop = page.getByTestId('mention-popover');
    await mentionPop.waitFor({ state: 'visible' });
    await mentionPop
      .getByTestId('mention-option')
      .filter({ hasText: 'Mention Target Ref' })
      .first()
      .click();
    await replyInput.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('Line 1');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('Line 2');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('Line 3');

    // Open ForkProviderDialog and arm Composer Fork (must stay available even when draft.text is non-empty!)
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('provider-option-proxy-claude').click();
    const forkDialog = page.getByTestId('fork-provider-dialog');
    await forkDialog.waitFor({ state: 'visible' });
    await forkDialog.getByTestId('fork-arm-btn').click();
    await forkDialog.waitFor({ state: 'hidden' });
    await page.getByTestId('fork-armed-banner').waitFor({ state: 'visible' });

    // Attempt 1: backend fails -> full draft (text, attachment, image, armed banner) preserved in Composer
    fx.setFailNextLocalClaudeFork(true);
    await page.getByTestId('send').click();
    await page.locator('[role="alert"]').first().waitFor({ state: 'visible', timeout: 10_000 });
    const textAfterFail = (await replyInput.innerText()) ?? '';
    assert.ok(
      textAfterFail.includes('@Mention Target Ref') &&
        textAfterFail.includes('Line 1') &&
        textAfterFail.includes('Line 2') &&
        textAfterFail.includes('Line 3'),
      `draft text lost: ${textAfterFail}`,
    );
    assert.ok(
      await page.getByText('notes.txt').first().isVisible(),
      'file attachment chip must be preserved on failure',
    );
    assert.ok(await page.getByTestId('fork-armed-banner').isVisible());

    // Attempt 2: succeeds -> real PNG bytes, attachment text, mention identity, multiline text delivered
    const beforeForks = fx.localForks.length;
    const [forkReq, forkRes] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/fork') && r.method() === 'POST'),
      page.waitForResponse((r) => r.url().includes('/fork') && r.request().method() === 'POST'),
      page.getByTestId('send').click(),
    ]);
    assert.equal(forkRes.status(), 200);
    const forkBody = forkReq.postDataJSON() as { requestId: string; mentions?: SessionMention[] };
    assert.equal(fx.localForks.length, beforeForks + 1);
    const delivered = fx.localForks.at(-1)!;
    assert.equal(delivered.requestId, forkBody.requestId);
    assert.equal(delivered.images.length, 1);
    assert.equal(Buffer.from(delivered.images[0]!.data, 'base64').equals(ONE_PIXEL_PNG), true);
    assert.ok(
      delivered.text?.includes('Line 1\nLine 2\nLine 3') && delivered.text.includes('notes.txt'),
    );
    assert.ok(
      delivered.text?.includes(otherSession.id) ||
        forkBody.mentions?.some((m) => m.sessionId === otherSession.id),
    );
    await page.getByTestId('fork-armed-banner').waitFor({ state: 'hidden' });

    // Target session draft cleared; unrelated session B draft intact
    await gotoSession(page, fx.address, claudeSrc.id, 'Draft migration checklist');
    assert.equal(((await replyInput.innerText()) ?? '').trim(), '');
    await gotoSession(page, fx.address, otherSession.id, 'Spec notes');
    assert.ok(((await replyInput.innerText()) ?? '').includes('Keep session B draft intact'));

    // Remote cross-runtime fork verifies boundCwd alignment, multiline handoff, and PNG delivery on remote DeviceNode
    const remoteSrc = fx.byNative('remote-claude-src');
    const remoteBefore = fx.remoteCreates.length;
    const remoteCross = await fx.client.fork(remoteSrc.id, randomUUID(), {
      agent: 'codex',
      text: 'Remote multiline\nline two',
      images: [{ mediaType: 'image/png', data: ONE_PIXEL_PNG.toString('base64') }],
      settings: { provider: 'native' },
    });
    assert.ok(remoteCross.sessionId);
    assert.equal(fx.remoteCreates.length, remoteBefore + 1);
    const remoteDelivered = fx.remoteCreates.at(-1)!;
    assert.equal(remoteDelivered.cwd, fx.boundDir);
    assert.ok(remoteDelivered.text.includes('Remote multiline\nline two'));
    assert.equal(remoteDelivered.images.length, 1);
    assert.equal(
      Buffer.from(remoteDelivered.images[0]!.data, 'base64').equals(ONE_PIXEL_PNG),
      true,
    );

    // Continue contract: summary + instruction only, never silently claims attachments were transferred
    const failedSrc = fx.byNative('local-fail-len-119');
    await gotoSession(page, fx.address, failedSrc.id, 'Quota reached');
    await page.locator('[data-testid$="-continue-new-chat"]').first().click();
    const contDialog = page.getByTestId('continue-session-dialog');
    await contDialog.waitFor({ state: 'visible' });
    assert.equal(
      /附件已|attachments? (copied|transferred|carried)/i.test(
        (await contDialog.textContent()) ?? '',
      ),
      false,
    );
    const [contReq, contRes] = await Promise.all([
      page.waitForRequest((r) => isSessionCreateRequest(r)),
      page.waitForResponse((r) => isSessionCreateRequest(r.request())),
      contDialog.getByTestId('continue-confirm-btn').click(),
    ]);
    assert.equal(contRes.status(), 200);
    const contBody = extractCreateBody<{
      images?: unknown;
      mentions?: SessionMention[];
      text: string;
    }>(contReq);
    assert.equal(contBody.images, undefined);
    assert.equal(contBody.mentions?.length, 1);
    assert.ok(contBody.text.includes('Failed request for len-119'));

    await assertCleanLayout(page, 'E1-03', errors);
    await context.close();
  },
);
