import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierNodePluginHost, PierPluginServerHost } from '@ai-pier/core/plugin';
import { createPreviewPlugin } from '../../../plugins/preview/src/index.ts';

test('QA3-D004: preview HTTP sessionRegistry stays strictly bounded by maxSessions even when evicted sessions are never queried or deleted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-preview-qa3-d004-'));
  const targetServer = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>Preview Cap Probe</title></head><body>ok</body></html>');
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = targetServer.address();
  assert.ok(addr && typeof addr === 'object');
  const targetUrl = `http://127.0.0.1:${addr.port}/`;

  const maxSessions = 2;
  const plugin = createPreviewPlugin({ disableHeadless: true, maxSessions });
  const rpcMethods = new Map<string, (params: unknown, ctx: { signal: AbortSignal }) => unknown>();

  const nodeHost = {
    deviceId: 'local',
    deviceName: 'Local',
    stateDir: dir,
    config: { maxSessions, disableHeadless: true },
    log: () => {},
    registerMethod: (
      name: string,
      fn: (params: unknown, ctx: { signal: AbortSignal }) => unknown,
    ) => {
      rpcMethods.set(name, fn);
    },
    registerStreamHandler: () => {},
  } as unknown as PierNodePluginHost;

  let nodeHandle: Awaited<ReturnType<NonNullable<typeof plugin.node>>> | undefined;
  let serverHandle: Awaited<ReturnType<NonNullable<typeof plugin.server>>> | undefined;

  const api = Fastify();
  api.setErrorHandler((err: unknown, _req, reply) => {
    const status = err instanceof PierError ? err.status : 500;
    const code = err instanceof PierError ? err.code : 'internal_error';
    const message = err instanceof Error ? err.message : String(err);
    reply.status(status).send({ error: { code, message } });
  });

  const serverHost = {
    stateDir: dir,
    options: {},
    registerAgentTool: () => {},
    registerRoutes: (register: (app: typeof api) => void) => {
      register(api);
    },
    listDevices: async () => [
      {
        id: 'local',
        name: 'Local',
        local: true,
        online: true,
        plugins: [{ id: '@ai-pier/plugin-preview', namespace: 'preview', enabled: true }],
      },
    ],
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' }),
    authorizeResource: async () => true,
    authorizeDirectory: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
    registerWebSocket: () => ({ revoke: () => {}, close: () => {} }),
    onDeviceEvent: () => () => {},
    callDevicePlugin: async <T>(
      _deviceId: string,
      _namespace: string,
      method: string,
      params: unknown,
    ) => {
      const fn = rpcMethods.get(method);
      if (!fn) throw new PierError('method_not_found', `Missing method ${method}`, 404);
      return (await fn(params, { signal: new AbortController().signal })) as T;
    },
  } as unknown as PierPluginServerHost;

  try {
    nodeHandle = await plugin.node!(nodeHost);
    serverHandle = await plugin.server!(serverHost);
    const createdIds: string[] = [];
    // Create 5 sessions (> maxSessions=2) without EVER calling GET/frame/DELETE in between.
    for (let i = 0; i < 5; i += 1) {
      const res = await api.inject({
        method: 'POST',
        url: '/plugins/preview/sessions',
        payload: { url: targetUrl, mode: 'sandbox' },
      });
      assert.equal(res.statusCode, 200);
      const summary = res.json() as {
        id: string;
        evictedSessionIds?: unknown;
        maxSessions?: unknown;
      };
      assert.ok(summary.id);
      // Internal eviction metadata must not leak into public PreviewSessionSummary response.
      assert.equal('evictedSessionIds' in summary, false);
      assert.equal('maxSessions' in summary, false);
      createdIds.push(summary.id);
    }

    // Without touching any old IDs, DELETE the last surviving session and inspect activeSessions:
    // if HTTP sessionRegistry stayed bounded to maxSessions=2, deleting 1 leaves exactly 1 (not 4!).
    const delLast = await api.inject({
      method: 'DELETE',
      url: `/plugins/preview/sessions/${createdIds[4]}`,
    });
    assert.equal(delLast.statusCode, 200);
    const delLastBody = delLast.json() as { deleted: boolean; activeSessions: number };
    assert.equal(delLastBody.deleted, true);
    assert.equal(
      delLastBody.activeSessions,
      1,
      'HTTP sessionRegistry must stay bounded to maxSessions=2 before any GET/DELETE on evicted IDs',
    );

    // Evicted older IDs must immediately return 404.
    for (const evictedId of createdIds.slice(0, 3)) {
      const getOld = await api.inject({
        method: 'GET',
        url: `/plugins/preview/sessions/${evictedId}`,
      });
      assert.equal(getOld.statusCode, 404);
    }

    // Deleting the remaining active session leaves activeSessions = 0.
    const delRemaining = await api.inject({
      method: 'DELETE',
      url: `/plugins/preview/sessions/${createdIds[3]}`,
    });
    assert.equal(delRemaining.statusCode, 200);
    const delRemainingBody = delRemaining.json() as { deleted: boolean; activeSessions: number };
    assert.equal(delRemainingBody.deleted, true);
    assert.equal(delRemainingBody.activeSessions, 0);

    // 2. Concurrent 5 POSTs via Promise.all must keep BOTH engine and HTTP registry strictly <= maxSessions=2.
    const concurrentResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        api.inject({
          method: 'POST',
          url: '/plugins/preview/sessions',
          payload: { url: targetUrl, mode: 'sandbox' },
        }),
      ),
    );
    const concurrentIds = concurrentResponses.map((r) => {
      assert.equal(r.statusCode, 200);
      return (r.json() as { id: string }).id;
    });

    const listFromEngine = (await rpcMethods.get('session.list')!(undefined, {
      signal: new AbortController().signal,
    })) as { sessions: Array<{ summary: { id: string } }> };
    assert.equal(
      listFromEngine.sessions.length,
      maxSessions,
      'Engine must have strictly maxSessions=2 after 5 concurrent POSTs (0 invisible leaks)',
    );
    const liveIds = listFromEngine.sessions.map((s) => s.summary.id);
    assert.deepEqual(liveIds, concurrentIds.slice(-maxSessions));

    // 3. Failed creation while at full capacity must NOT prematurely evict healthy sessions or split HTTP/engine state.
    const failedCreate = await api.inject({
      method: 'POST',
      url: '/plugins/preview/sessions',
      payload: { url: 'http://127.0.0.1:1/unreachable-port', mode: 'sandbox' },
    });
    assert.ok(failedCreate.statusCode >= 400);

    const engineAfterFail = (await rpcMethods.get('session.list')!(undefined, {
      signal: new AbortController().signal,
    })) as { sessions: Array<{ summary: { id: string } }> };
    assert.equal(engineAfterFail.sessions.length, maxSessions);
    for (const liveId of liveIds) {
      const checkLive = await api.inject({
        method: 'GET',
        url: `/plugins/preview/sessions/${liveId}`,
      });
      assert.equal(checkLive.statusCode, 200);
    }

    // Deleting all visible sessions drains BOTH HTTP registry and engine to 0.
    for (let i = 0; i < liveIds.length; i += 1) {
      const delRes = await api.inject({
        method: 'DELETE',
        url: `/plugins/preview/sessions/${liveIds[i]}`,
      });
      assert.equal(delRes.statusCode, 200);
      assert.equal(
        (delRes.json() as { activeSessions: number }).activeSessions,
        liveIds.length - i - 1,
      );
    }
    const engineFinal = (await rpcMethods.get('session.list')!(undefined, {
      signal: new AbortController().signal,
    })) as { sessions: Array<{ summary: { id: string } }> };
    assert.equal(engineFinal.sessions.length, 0);
  } finally {
    await serverHandle?.close?.();
    if (typeof nodeHandle === 'function') await nodeHandle();
    else await nodeHandle?.close?.();
    await api.close();
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
