import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { chromium } from 'playwright';
import {
  extractMentionDigest,
  formatMentionEnvelope,
  parseMentionEnvelope,
  resolveMentionSummaryNeed,
  shouldAutoSummarizeMention,
  type Adapter,
  type Detail,
  type Message,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';

const execFileAsync = promisify(execFile);

test('Core SessionMention protocol: envelope round-trip, smart auto-summary matrix, and concise digest', () => {
  // 1. Smart auto-summary decision matrix
  assert.equal(
    shouldAutoSummarizeMention({
      receiverDeviceId: undefined,
      receiverHasMcp: false,
      targetDeviceId: undefined,
    }),
    false,
    'same-device local non-MCP defaults to pure reference',
  );
  assert.equal(
    shouldAutoSummarizeMention({
      receiverDeviceId: 'dev-a',
      receiverHasMcp: false,
      targetDeviceId: 'dev-a',
    }),
    false,
    'same remote device non-MCP defaults to pure reference',
  );
  assert.equal(
    shouldAutoSummarizeMention({
      receiverDeviceId: undefined,
      receiverHasMcp: true,
      targetDeviceId: 'dev-b',
    }),
    false,
    'cross-device WITH MCP defaults to pure reference',
  );
  assert.equal(
    shouldAutoSummarizeMention({
      receiverDeviceId: undefined,
      receiverHasMcp: false,
      targetDeviceId: 'dev-b',
    }),
    true,
    'cross-device WITHOUT MCP auto-attaches concise summary',
  );
  assert.equal(
    resolveMentionSummaryNeed('summary', {
      receiverDeviceId: undefined,
      receiverHasMcp: true,
      targetDeviceId: undefined,
    }),
    true,
    'manual summary override always attaches summary',
  );
  assert.equal(
    resolveMentionSummaryNeed('reference', {
      receiverDeviceId: undefined,
      receiverHasMcp: false,
      targetDeviceId: 'dev-b',
    }),
    false,
    'manual reference override suppresses summary even cross-device',
  );

  // 2. Envelope format & lossless parse round-trip
  const delivered = formatMentionEnvelope(
    '请结合 @数据核对-问题排查 和 @Mac远程节点 核对口径',
    [
      {
        sessionId: 'codex.src.local-1',
        title: '数据核对-问题排查',
        agent: 'codex',
        deviceName: '中心设备',
        cwd: '/workspace/analytics',
        hasSummary: false,
      },
      {
        sessionId: 'device.mac-1.codex.src.remote-2',
        title: 'Mac远程节点',
        agent: 'codex',
        deviceName: 'MacBook',
        hasSummary: true,
        summary: '已完成 "双口径" 核对，差异已归零。',
      },
    ],
    { receiverHasMcp: true },
  );
  assert.match(delivered, /<pier-mentions>/);
  assert.match(delivered, /session_read/);
  const parsed = parseMentionEnvelope(delivered);
  assert.equal(parsed.text, '请结合 @数据核对-问题排查 和 @Mac远程节点 核对口径');
  assert.equal(parsed.mentions.length, 2);
  assert.equal(parsed.mentions[0].sessionId, 'codex.src.local-1');
  assert.equal(parsed.mentions[0].summary, undefined);
  assert.equal(parsed.mentions[1].sessionId, 'device.mac-1.codex.src.remote-2');
  assert.equal(parsed.mentions[1].summary, '已完成 "双口径" 核对，差异已归零。');

  // 3. Digest extraction strips nested mention envelopes & persona-view cards
  const detail: Detail = {
    session: {
      id: 'codex.s.1',
      agent: 'codex',
      nativeId: '1',
      title: 'Test',
      cwd: '/tmp',
      updatedAt: '2026-12-15T10:00:00Z',
      activity: { state: 'idle' },
    },
    messages: [
      { id: 'u1', role: 'user', text: '排查一下' },
      {
        id: 'a1',
        role: 'assistant',
        text: '```persona-view\n{"title":"card"}\n```\n最终结论：接口 A 缺少分页校验，已修复并回归通过。',
      },
    ],
    access: { mode: 'reply' },
    acceptsImages: false,
  };
  const digest = extractMentionDigest(detail);
  assert.equal(digest, '最终结论：接口 A 缺少分页校验，已修复并回归通过。');
});

test(
  'End-to-end @session mentions: smart local/cross-device resolution, share isolation, CLI --mention, and clickable Web chips',
  { timeout: 90_000 },
  async () => {
    const hubState = await mkdtemp(join(tmpdir(), 'pier-mentions-hub-'));
    const nodeState = await mkdtemp(join(tmpdir(), 'pier-mentions-node-'));

    const hubJournal = new SendJournal(hubState);
    const nodeJournal = new SendJournal(nodeState);
    const hubDeviceStore = new DevicesStore(hubState, 'CenterHub');
    const nodeDeviceStore = new DevicesStore(nodeState, 'MacNode');

    const localAId = '11111111-1111-4111-8111-111111111111';
    const localBId = '22222222-2222-4222-8222-222222222222';
    const localMcpId = '33333333-3333-4333-8333-333333333333';
    const remoteId = '44444444-4444-4444-8444-444444444444';

    const localHistory = new Map<string, Message[]>([
      [
        localAId,
        [
          { id: 'a-u1', role: 'user', text: '开始全量数据纠偏' },
          { id: 'a-a1', role: 'assistant', text: '全量纠偏脚本已就绪。' },
        ],
      ],
      [
        localBId,
        [
          { id: 'b-u1', role: 'user', text: '排查数据差异原因' },
          { id: 'b-a1', role: 'assistant', text: '排查结论：时区按 UTC+8 对齐即可消除偏差。' },
        ],
      ],
      [
        localMcpId,
        [
          { id: 'm-u1', role: 'user', text: '主控协同会话' },
          { id: 'm-a1', role: 'assistant', text: '已开启跨设备协作。' },
        ],
      ],
    ]);
    const deliveredTo = new Map<string, string[]>();

    const localSessions: Record<string, NativeSession> = {
      [localAId]: {
        nativeId: localAId,
        title: '数据核对-全量纠偏',
        cwd: '/tmp/analytics',
        updatedAt: '2026-12-15T10:02:00.000Z',
        activity: { state: 'idle' },
      },
      [localBId]: {
        nativeId: localBId,
        title: '数据核对-问题排查',
        cwd: '/tmp/analytics',
        updatedAt: '2026-12-15T10:01:00.000Z',
        activity: { state: 'idle' },
      },
      [localMcpId]: {
        nativeId: localMcpId,
        title: '跨设备主控协调',
        cwd: '/tmp/analytics',
        updatedAt: '2026-12-15T10:00:00.000Z',
        activity: { state: 'idle' },
      },
    };
    const mcp = hubJournal.sessionMcp('S', () => ({}));
    mcp.remember(localMcpId, 'read-write');

    const localAdapter: Adapter = {
      agent: 'codex',
      pierMcpAccess: (id) => mcp.access(id),
      async list() {
        return Object.values(localSessions);
      },
      async lookup(id) {
        return localSessions[id];
      },
      async read(id) {
        return {
          session: localSessions[id],
          messages: localHistory.get(id) ?? [],
          access: { mode: 'reply' },
          acceptsImages: false,
        };
      },
      async send(id, text, _images, _settings, context) {
        const list = deliveredTo.get(id) ?? [];
        list.push(text);
        deliveredTo.set(id, list);
        const hist = localHistory.get(id) ?? [];
        hist.push({
          id: 'u-' + hist.length,
          role: 'user',
          text,
          sourceMessageId: context?.requestId,
        });
        hist.push({ id: 'a-' + hist.length, role: 'assistant', text: '收到提及。' });
        localHistory.set(id, hist);
        return { nativeId: id };
      },
    };

    const remoteSession: NativeSession = {
      nativeId: remoteId,
      title: 'Mac压测基准报告',
      cwd: '/Users/dev/bench',
      updatedAt: '2026-12-15T10:03:00.000Z',
      activity: { state: 'idle' },
    };
    const remoteAdapter: Adapter = {
      agent: 'codex',
      async list() {
        return [remoteSession];
      },
      async lookup() {
        return remoteSession;
      },
      async read() {
        return {
          session: remoteSession,
          messages: [
            { id: 'r-u1', role: 'user', text: '跑一轮基准压测' },
            { id: 'r-a1', role: 'assistant', text: 'Mac压测结论：P99 延迟稳定在 38ms。' },
          ],
          access: { mode: 'reply' },
          acceptsImages: false,
        };
      },
      async send() {
        return { nativeId: remoteId };
      },
    };

    const hub = new DeviceHub(hubDeviceStore);
    const federated = new FederatedService(
      [{ adapter: localAdapter, source: 'S' }],
      () => true,
      hub,
      hubJournal,
    );
    const hubServer = buildServer({
      service: federated,
      journal: hubJournal,
      hub,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });

    const nodeHub = new DeviceHub(nodeDeviceStore);
    const nodeService = new PierService([{ adapter: remoteAdapter, source: 'R' }], () => true);
    const node = new DeviceNode(nodeDeviceStore, nodeService, nodeJournal);
    const nodeServer = buildServer({
      service: nodeService,
      journal: nodeJournal,
      hub: nodeHub,
      node,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });

    let browser;
    try {
      const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });
      const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
      await node.start();
      const client = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });
      const nodeClient = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });

      // Pair remote Mac node with hub via standard invitation flow
      const invitation = await client.deviceInvitation(hubUrl);
      await nodeClient.joinDevice(invitation.link);

      // Wait until remote Mac session appears in hub catalog
      let fullRemoteId = '';
      for (let i = 0; i < 40; i++) {
        const list = await client.list();
        const found = list.sessions.find((s) => s.title === 'Mac压测基准报告');
        if (found) {
          fullRemoteId = found.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(fullRemoteId, 'remote Mac session appeared on hub');

      const catalog = await client.list();
      const fullLocalA = catalog.sessions.find((s) => s.nativeId === localAId)!.id;
      const fullLocalB = catalog.sessions.find((s) => s.nativeId === localBId)!.id;
      const fullLocalMcp = catalog.sessions.find((s) => s.nativeId === localMcpId)!.id;

      // 1. Cross-device WITHOUT MCP (auto) -> MUST auto-attach remote concise summary!
      await client.send(fullLocalA, '对照 @Mac压测基准报告 确认指标', crypto.randomUUID(), {
        mentions: [{ sessionId: fullRemoteId, mode: 'auto' }],
      });
      const autoRemoteDelivered = deliveredTo.get(localAId)!.at(-1)!;
      assert.match(autoRemoteDelivered, /<pier-mentions>/);
      assert.match(autoRemoteDelivered, /summary="Mac压测结论：P99 延迟稳定在 38ms。"/);

      // 2. Cross-device WITH MCP (auto) -> MUST stay pure reference (no summary bloat) + MCP hint!
      await client.send(fullLocalMcp, '请读取 @Mac压测基准报告', crypto.randomUUID(), {
        mentions: [{ sessionId: fullRemoteId, mode: 'auto' }],
      });
      const mcpRemoteDelivered = deliveredTo.get(localMcpId)!.at(-1)!;
      assert.match(mcpRemoteDelivered, /<pier-mentions>/);
      assert.doesNotMatch(mcpRemoteDelivered, /summary=/);
      assert.match(mcpRemoteDelivered, /session_read/);

      // 3. Share guest (even with reply permission) MUST be blocked from attaching mentions (403)
      const share = await client.createSessionShare(fullLocalA, {
        password: 'share-secret-pw',
        mode: 'reply',
      });
      const loginRes = await fetch(`${hubUrl}/api/shares/${share.id}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: hubUrl },
        body: JSON.stringify({ password: 'share-secret-pw' }),
      });
      const { token: guestToken } = (await loginRes.json()) as { token: string };
      const guestMentionRes = await fetch(
        `${hubUrl}/api/sessions/${encodeURIComponent(fullLocalA)}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: hubUrl,
            Authorization: `Bearer ${guestToken}`,
          },
          body: JSON.stringify({
            text: 'try leak',
            requestId: crypto.randomUUID(),
            mentions: [{ sessionId: fullLocalB, mode: 'summary' }],
          }),
        },
      );
      assert.equal(guestMentionRes.status, 403);

      // 4. CLI --mention <id>:summary works end-to-end
      const hubPort = new URL(hubUrl).port;
      await execFileAsync(
        process.execPath,
        [
          'apps/daemon/src/cli.ts',
          'send',
          fullLocalA,
          '--text',
          'CLI 提及验证',
          '--mention',
          `${fullLocalB}:summary`,
        ],
        {
          env: {
            ...process.env,
            PIER_PORT: hubPort,
            PIER_STATE_DIR: hubState,
          },
        },
      );
      const cliDelivered = deliveredTo.get(localAId)!.at(-1)!;
      assert.match(cliDelivered, /CLI 提及验证/);
      assert.match(cliDelivered, /排查结论：时区按 UTC\+8 对齐即可消除偏差。/);

      // 5. Playwright Browser E2E: type @ in Composer -> smart ranking puts sibling session first -> pick -> send -> clean inline clickable chip opens preview drawer!
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
      await page.goto(
        `${hubUrl}/#token=${encodeURIComponent(hubJournal.token)}&session=${encodeURIComponent(fullLocalA)}`,
      );
      const input = page.getByTestId('reply-input');
      await input.waitFor();

      // Type '@' to trigger inline mention popover
      await input.click();
      await input.pressSequentially('请核对 @');
      const popover = page.getByTestId('mention-popover');
      await popover.waitFor();

      // Sibling session (same prefix + same cwd) should rank #1!
      const firstOption = popover.getByTestId('mention-option').first();
      assert.match((await firstOption.textContent()) ?? '', /数据核对-问题排查/);

      // Popover should stay clean without exposing internal summary policy copy
      const popoverText = await popover.innerText();
      assert.equal(popoverText.includes('同机纯引用'), false);
      assert.equal(popoverText.includes('自动附摘要'), false);

      // Press Enter to insert @数据核对-问题排查
      await input.press('Enter');
      await popover.waitFor({ state: 'hidden' });

      // Draft chip stays clean (@title only, no internal policy badge)
      const draftChip = page.getByTestId('draft-mention-chip');
      await draftChip.waitFor();
      const draftChipText = (await draftChip.innerText()).trim();
      assert.match(draftChipText, /@数据核对-问题排查/);
      assert.equal(draftChipText.includes('纯引用'), false);
      assert.equal(draftChipText.includes('自动附摘要'), false);

      // Send via button -> verify delivered text is pure reference (no summary=)
      await page.getByTestId('send').click();
      const inlineMention = page
        .getByTestId('transcript')
        .locator('button.flow-mention-inline[data-testid="message-mention"]')
        .filter({ hasText: '@数据核对-问题排查' });
      await inlineMention.waitFor();
      // Earlier CLI --mention (which did not write @title in prose) renders as a clean bar chip
      await page
        .getByTestId('transcript')
        .locator('button.flow-mention-chip[data-testid="message-mention"]')
        .filter({ hasText: '@数据核对-问题排查' })
        .waitFor();
      const webLocalDelivered = deliveredTo.get(localAId)!.at(-1)!;
      assert.match(webLocalDelivered, /<pier-mentions>/);
      assert.doesNotMatch(webLocalDelivered, /summary=/);

      // Verify raw <pier-mentions> tag is completely hidden from transcript prose!
      const transcriptText = await page.getByTestId('transcript').innerText();
      assert.equal(transcriptText.includes('<pier-mentions>'), false);

      // Click the inline @数据核对-问题排查 chip -> opens slide-over preview drawer showing target's conversation!
      await inlineMention.click();
      const drawer = page.getByRole('dialog', { name: '穿透会话检查器' });
      await drawer.waitFor();
      await drawer.getByText('排查结论：时区按 UTC+8 对齐即可消除偏差。').waitFor();
    } finally {
      await browser?.close();
      await nodeServer.close();
      await hubServer.close();
      await rm(hubState, { recursive: true, force: true });
      await rm(nodeState, { recursive: true, force: true });
    }
  },
);
