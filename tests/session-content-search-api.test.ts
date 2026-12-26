import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type {
  Adapter,
  AdapterDetailReadOptions,
  Message,
  NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierClient } from '../packages/sdk/src/index.ts';

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));

test(
  'HTTP /api/sessions/search(scope), ETag, SDK, CLI pier find, MCP sessions_find, Share 403, and multi-tenant ACL',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-search-api-'));
    const idAlpha = randomUUID();
    const idBeta = randomUUID();
    const sessions = new Map<string, { meta: NativeSession; messages: Message[] }>([
      [
        idAlpha,
        {
          meta: {
            nativeId: idAlpha,
            cwd: join(dir, 'alpha'),
            title: '年终总结草稿',
            updatedAt: '2026-12-26T10:00:00Z',
          },
          messages: [
            {
              id: 'alpha-u1',
              role: 'user',
              text: '2026年快结束了，希望给我一封信',
              at: '2026-12-26T09:58:00Z',
            },
            {
              id: 'alpha-a1',
              role: 'assistant',
              text: '好的，这里为你写好了一封温暖的岁末回信。',
              at: '2026-12-26T09:59:00Z',
            },
          ],
        },
      ],
      [
        idBeta,
        {
          meta: {
            nativeId: idBeta,
            cwd: join(dir, 'beta'),
            title: '2026年架构路线图',
            updatedAt: '2026-12-26T11:00:00Z',
          },
          messages: [
            {
              id: 'beta-u1',
              role: 'user',
              text: '请整理下一阶段灰度上线检查项',
              at: '2026-12-26T10:59:00Z',
            },
          ],
        },
      ],
    ]);

    const backfillReadOptions: Array<AdapterDetailReadOptions | undefined> = [];
    const adapter: Adapter = {
      agent: 'claude',
      list: async () => [...sessions.values()].map((s) => s.meta),
      lookup: async (id) => sessions.get(id)!.meta,
      read: async (id, options) => {
        backfillReadOptions.push(options);
        const entry = sessions.get(id)!;
        return { session: entry.meta, access: { mode: 'reply' }, messages: [...entry.messages] };
      },
      send: async (id) => ({ nativeId: id }),
    };

    const service = new PierService([{ adapter, source: dir }], () => true);
    const journal = new SendJournal(dir);
    let userAliceSessionId = '';
    const daemon = buildServer({
      service,
      journal,
      searchBackfillDelayMs: 0,
      policy: {
        resolvePrincipal(req) {
          const user = req.headers['x-test-user'];
          if (user === 'alice') return { id: 'alice', role: 'user' };
          return undefined;
        },
        authorizeSession(principal, _action, { sessionId }) {
          if (principal.role === 'admin') return true;
          return principal.id === 'alice' && sessionId === userAliceSessionId;
        },
      },
    });
    const baseUrl = await daemon.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });

    const admin = new PierClient({ baseUrl, token: journal.token });
    const list = await admin.list();
    const alphaSession = list.sessions.find((s) => s.nativeId === idAlpha)!;
    const betaSession = list.sessions.find((s) => s.nativeId === idBeta)!;
    assert.ok(alphaSession && betaSession);
    userAliceSessionId = betaSession.id;
    journal.setSessionIsolation(betaSession.id, { delegatedOwnerId: 'alice' });
    journal.lockSessionPermissionMode(betaSession.id, 'read-only');

    // Wait for bounded background backfill to complete (use empty query so search priority does not pause backfill)
    let backfilled = false;
    for (let i = 0; i < 60; i += 1) {
      const probe = await admin.find('', { scope: 'content' });
      if (
        (probe.contentIndex?.indexedSessions ?? 0) >= 2 &&
        probe.contentIndex?.indexing === false
      ) {
        backfilled = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(backfilled, true, 'background backfill must index both local sessions');
    assert.ok(
      backfillReadOptions.some(
        (opt) =>
          opt?.recentTurns === 200 &&
          opt?.toolBodies === 'on-demand' &&
          opt?.bypassCache === true &&
          opt?.proseOnly === true,
      ),
      'background backfill must invoke bounded read({ recentTurns: 200, toolBodies: "on-demand", bypassCache: true, proseOnly: true })',
    );
    // Public HTTP /api/sessions/:id must never accept or forward bypassCache / proseOnly
    backfillReadOptions.length = 0;
    const publicReadResp = await fetch(
      `${baseUrl}/api/sessions/${encodeURIComponent(alphaSession.id)}?turns=2&toolBodies=on-demand&bypassCache=true&proseOnly=true`,
      { headers: { authorization: `Bearer ${journal.token}` } },
    );
    assert.equal(publicReadResp.status, 200);
    assert.equal(backfillReadOptions.length, 1);
    assert.deepEqual(backfillReadOptions[0], { recentTurns: 2, toolBodies: 'on-demand' });
    assert.equal('bypassCache' in (backfillReadOptions[0] ?? {}), false);
    assert.equal('proseOnly' in (backfillReadOptions[0] ?? {}), false);

    // 1. Default scope='meta' only matches Beta (title has "2026年"), omits contentMatches
    const metaRes = await admin.find('2026年');
    assert.deepEqual(
      metaRes.sessions.map((s) => s.id),
      [betaSession.id],
    );
    assert.equal(metaRes.contentMatches, undefined);
    assert.equal(metaRes.contentIndex, undefined);

    // 2. scope='content' finds Alpha via message body
    const contentRes = await admin.find('2026年', { scope: 'content' });
    assert.deepEqual(
      contentRes.sessions.map((s) => s.id),
      [alphaSession.id],
    );
    assert.equal(contentRes.contentMatches?.length, 1);
    const match = contentRes.contentMatches![0]!;
    assert.equal(match.sessionId, alphaSession.id);
    assert.equal(match.messageId, 'alpha-u1');
    assert.equal(match.role, 'user');
    assert.ok(match.matchRanges.length > 0);
    assert.equal(
      match.snippet.slice(match.matchRanges[0]!.start, match.matchRanges[0]!.end),
      '2026年',
    );
    assert.equal(contentRes.contentIndex?.indexedSessions, 2);
    assert.equal(contentRes.contentIndex?.totalSessions, 2);

    // 3. scope='all' merges metadata (Beta) + content-only (Alpha)
    const allRes = await admin.find('2026年', { scope: 'all' });
    assert.deepEqual(
      allRes.sessions.map((s) => s.id),
      [betaSession.id, alphaSession.id],
    );
    assert.equal(allRes.contentMatches?.length, 1);

    // 4. ETag changes when scope changes or when new indexed content arrives
    const firstHttp = await fetch(
      `${baseUrl}/api/sessions/search?query=${encodeURIComponent('一封信')}&scope=content`,
      {
        headers: { authorization: `Bearer ${journal.token}` },
      },
    );
    assert.equal(firstHttp.status, 200);
    const etag1 = firstHttp.headers.get('etag');
    assert.ok(etag1);
    const cached304 = await fetch(
      `${baseUrl}/api/sessions/search?query=${encodeURIComponent('一封信')}&scope=content`,
      {
        headers: { authorization: `Bearer ${journal.token}`, 'if-none-match': etag1 },
      },
    );
    assert.equal(cached304.status, 304);

    // Update Alpha with new message & updatedAt, read to re-index, verify ETag busts
    sessions.get(idAlpha)!.meta.updatedAt = '2026-12-26T12:00:00Z';
    sessions.get(idAlpha)!.messages.push({
      id: 'alpha-u2',
      role: 'user',
      text: '补充一段关于一封信的新增内容',
      at: '2026-12-26T12:00:00Z',
    });
    await admin.read(alphaSession.id);
    let bustedStatus = 304;
    for (let i = 0; i < 30; i += 1) {
      const probe = await fetch(
        `${baseUrl}/api/sessions/search?query=${encodeURIComponent('一封信')}&scope=content`,
        {
          headers: { authorization: `Bearer ${journal.token}`, 'if-none-match': etag1 },
        },
      );
      bustedStatus = probe.status;
      if (bustedStatus === 200) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(bustedStatus, 200);

    // 5. Multi-tenant ACL isolation: alice can ONLY see Beta, never Alpha's content or index count
    const aliceResp = await fetch(
      `${baseUrl}/api/sessions/search?query=${encodeURIComponent('2026年')}&scope=all`,
      { headers: { 'x-test-user': 'alice' } },
    );
    assert.equal(aliceResp.status, 200);
    const aliceBody = (await aliceResp.json()) as {
      sessions: { id: string }[];
      contentMatches: { sessionId: string }[];
      contentIndex: { indexedSessions: number; totalSessions: number };
    };
    assert.deepEqual(
      aliceBody.sessions.map((s) => s.id),
      [betaSession.id],
    );
    assert.equal(aliceBody.contentMatches.length, 0);
    assert.equal(aliceBody.contentIndex.totalSessions, 1);
    assert.equal(aliceBody.contentIndex.indexedSessions, 1);

    // 6. Share guest token MUST receive 403 fail-closed across all search scopes
    const share = await admin.createSessionShare(betaSession.id, {
      password: 'share-secret-password',
      mode: 'read-only',
    });
    const loginResp = await fetch(`${baseUrl}/api/shares/${share.id}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'share-secret-password' }),
    });
    assert.equal(loginResp.status, 200);
    const { token: shareToken } = (await loginResp.json()) as { token: string };
    for (const scope of ['meta', 'content', 'all'] as const) {
      const denied = await fetch(
        `${baseUrl}/api/sessions/search?query=${encodeURIComponent('2026年')}&scope=${scope}`,
        { headers: { authorization: `Bearer ${shareToken}` } },
      );
      assert.equal(denied.status, 403, `share guest must be denied for scope=${scope}`);
    }

    // 7. CLI `pier find "一封信"` defaults to scope='all' and returns contentMatches
    const port = new URL(baseUrl).port;
    const cliEnv = { ...process.env, PIER_STATE_DIR: dir, PIER_PORT: port };
    const cliDefault = await execFileAsync(process.execPath, [cliEntry, 'find', '一封信'], {
      env: cliEnv,
    });
    const cliDefaultJson = JSON.parse(cliDefault.stdout) as {
      sessions: { id: string }[];
      contentMatches?: { sessionId: string; messageId: string }[];
    };
    assert.ok(cliDefaultJson.sessions.some((s) => s.id === alphaSession.id));
    assert.ok((cliDefaultJson.contentMatches?.length ?? 0) >= 1);

    const cliMetaOnly = await execFileAsync(
      process.execPath,
      [cliEntry, 'find', '一封信', '--scope', 'meta'],
      { env: cliEnv },
    );
    const cliMetaJson = JSON.parse(cliMetaOnly.stdout) as {
      sessions: { id: string }[];
      contentMatches?: unknown;
    };
    assert.equal(cliMetaJson.sessions.length, 0);
    assert.equal(cliMetaJson.contentMatches, undefined);

    // 8. MCP `sessions_find` supports scope='content' and scope='all'
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, 'mcp'],
      env: { PIER_STATE_DIR: dir, PIER_PORT: port },
      stderr: 'pipe',
    });
    const mcp = new Client({ name: 'search-mcp-test', version: '1' });
    t.after(async () => {
      await mcp.close();
    });
    await mcp.connect(transport);
    const { tools } = await mcp.listTools();
    const findTool = tools.find((tool) => tool.name === 'sessions_find');
    assert.ok(findTool?.description?.includes('scope="all"'));

    const mcpResult = CallToolResultSchema.parse(
      await mcp.callTool({
        name: 'sessions_find',
        arguments: { query: '岁末回信', scope: 'content' },
      }),
    );
    assert.equal(mcpResult.isError, undefined);
    const structured = mcpResult.structuredContent as {
      sessions: { id: string }[];
      contentMatches: { sessionId: string; messageId: string }[];
    };
    assert.equal(structured.sessions[0]?.id, alphaSession.id);
    assert.equal(structured.contentMatches[0]?.messageId, 'alpha-a1');
  },
);

test(
  'P1-4 deviceId=center pushdown and P2-6 scope=all pagination preserve local hits and nextCursor consistency',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-search-center-'));
    const localIds = [randomUUID(), randomUUID()];
    const localMap = new Map<string, { meta: NativeSession; messages: Message[] }>([
      [
        localIds[0]!,
        {
          meta: {
            nativeId: localIds[0]!,
            cwd: join(dir, 'local-1'),
            title: 'Center-Topic-1',
            updatedAt: '2026-12-25T10:00:00Z',
          },
          messages: [
            {
              id: 'loc-m1',
              role: 'user',
              text: 'center-needle 本机会话一',
              at: '2026-12-25T10:00:00Z',
            },
          ],
        },
      ],
      [
        localIds[1]!,
        {
          meta: {
            nativeId: localIds[1]!,
            cwd: join(dir, 'local-2'),
            title: 'Center-Topic-2',
            updatedAt: '2026-12-25T11:00:00Z',
          },
          messages: [
            {
              id: 'loc-m2',
              role: 'user',
              text: 'center-needle 本机会话二',
              at: '2026-12-25T11:00:00Z',
            },
          ],
        },
      ],
    ]);

    const extraMetaId = randomUUID();
    localMap.set(extraMetaId, {
      meta: {
        nativeId: extraMetaId,
        cwd: join(dir, 'local-3'),
        title: 'Center-Topic-3',
        updatedAt: '2026-12-25T12:00:00Z',
      },
      messages: [
        { id: 'loc-m3', role: 'user', text: '不相关的普通内容', at: '2026-12-25T12:00:00Z' },
      ],
    });
    const contentOnlyId = randomUUID();
    localMap.set(contentOnlyId, {
      meta: {
        nativeId: contentOnlyId,
        cwd: join(dir, 'local-4'),
        title: '无关键词标题',
        updatedAt: '2026-12-25T13:00:00Z',
      },
      messages: [
        {
          id: 'loc-m4',
          role: 'user',
          text: '这里正文包含 Center-Topic 关键内容',
          at: '2026-12-25T13:00:00Z',
        },
      ],
    });

    const adapter: Adapter = {
      agent: 'claude',
      list: async () => [...localMap.values()].map((s) => s.meta),
      lookup: async (id) => localMap.get(id)!.meta,
      read: async (id) => {
        const entry = localMap.get(id)!;
        return { session: entry.meta, access: { mode: 'reply' }, messages: [...entry.messages] };
      },
      send: async (id) => ({ nativeId: id }),
    };

    const { SqliteSessionSearchIndex } =
      await import('../apps/daemon/src/storage/session-search-index.ts');
    const searchStore = new SqliteSessionSearchIndex(dir);
    const journal = new SendJournal(dir);
    const { DeviceHub } = await import('../apps/daemon/src/device-hub.ts');
    const { DevicesStore } = await import('../apps/daemon/src/devices-store.ts');
    const devicesStore = new DevicesStore(dir, 'center-host');
    const hub = new DeviceHub(devicesStore);
    const { FederatedService } = await import('../apps/daemon/src/federated-service.ts');
    const fedService = new FederatedService([{ adapter, source: dir }], () => true, hub, journal);
    const daemon = buildServer({
      service: fedService,
      hub,
      journal,
      sessionSearch: searchStore,
      searchBackfillDelayMs: null,
    });
    const baseUrl = await daemon.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await daemon.close();
      await searchStore.close();
      await rm(dir, { recursive: true, force: true });
    });

    // Enroll a remote device with 25 NEWER sessions that all match "center-needle"
    const remoteDeviceId = randomUUID();
    await devicesStore.enroll(remoteDeviceId, 'Remote Mac', 'tok-remote-1');
    const remoteSessions = Array.from({ length: 25 }, (_, i) => ({
      id: `claude.111111111111111111111111.rem-${i}`,
      nativeId: `rem-${i}`,
      agent: 'claude',
      cwd: `/remote/proj-${i}`,
      title: `Remote Session ${i}`,
      updatedAt: new Date(Date.parse('2026-12-26T10:00:00Z') + i * 60_000).toISOString(),
      activity: { state: 'idle' as const },
    }));
    await devicesStore.snapshot(remoteDeviceId, remoteSessions, []);

    const admin = new PierClient({ baseUrl, token: journal.token });
    const catalog = await admin.list();
    // Index all 25 remote sessions + 4 local sessions directly into searchStore
    for (const s of catalog.sessions) {
      if (s.device) {
        await searchStore.upsertSession(s.id, s.updatedAt, [
          {
            messageId: `rm-${s.nativeId}`,
            role: 'user',
            createdAt: s.updatedAt,
            content: `center-needle 远端较新消息 ${s.nativeId}`,
          },
        ]);
      } else {
        const entry = localMap.get(s.nativeId)!;
        await searchStore.upsertSession(
          s.id,
          s.updatedAt,
          entry.messages.map((m) => ({
            messageId: m.id,
            role: m.role as 'user' | 'assistant',
            createdAt: m.at ?? s.updatedAt,
            content: m.text,
          })),
        );
      }
    }

    // P1-4: With deviceId='center', the 25 newer remote hits must NOT crowd out the 2 older local hits
    const centerOnly = await admin.find('center-needle', {
      scope: 'content',
      deviceId: 'center',
      limit: 20,
    });
    assert.equal(centerOnly.contentMatches?.length, 2);
    assert.ok(centerOnly.contentMatches!.every((m) => !m.device));
    assert.equal(centerOnly.contentIndex?.totalSessions, 4);
    assert.equal(centerOnly.contentIndex?.indexedSessions, 4);

    // P2-6d: scope=all with meta full page (limit=2 out of 3 meta matches + 1 content-only match)
    const page1Resp = await fetch(
      `${baseUrl}/api/sessions/search?query=${encodeURIComponent('Center-Topic')}&scope=all&deviceId=center&limit=2`,
      { headers: { authorization: `Bearer ${journal.token}` } },
    );
    assert.equal(page1Resp.status, 200);
    const page1 = (await page1Resp.json()) as {
      sessions: { id: string }[];
      totalMatches: number;
      omittedMatches: number;
      nextCursor?: string;
      contentMatches?: { sessionId: string }[];
    };
    assert.equal(page1.sessions.length, 2);
    assert.equal(page1.totalMatches, 4);
    assert.equal(page1.omittedMatches, 2);
    assert.ok(page1.nextCursor, 'scope=all must keep nextCursor when more metadata matches remain');
    assert.equal(page1.contentMatches?.length, 1);

    const page2Resp = await fetch(
      `${baseUrl}/api/sessions/search?query=${encodeURIComponent('Center-Topic')}&scope=all&deviceId=center&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
      { headers: { authorization: `Bearer ${journal.token}` } },
    );
    assert.equal(page2Resp.status, 200);
    const page2 = (await page2Resp.json()) as { sessions: { id: string }[]; nextCursor?: string };
    assert.equal(page2.sessions.length, 1);
    assert.equal(page2.nextCursor, undefined);
  },
);
