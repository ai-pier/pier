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
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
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

    const adapter: Adapter = {
      agent: 'claude',
      list: async () => [...sessions.values()].map((s) => s.meta),
      lookup: async (id) => sessions.get(id)!.meta,
      read: async (id) => {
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

    // Trigger reads so both sessions are guaranteed indexed immediately
    await admin.read(alphaSession.id);
    await admin.read(betaSession.id);

    // Wait briefly for opportunistic indexing promises to flush
    for (let i = 0; i < 30; i += 1) {
      const probe = await admin.find('一封信', { scope: 'content' });
      if (
        (probe.contentMatches?.length ?? 0) > 0 &&
        (probe.contentIndex?.indexedSessions ?? 0) >= 2
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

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
