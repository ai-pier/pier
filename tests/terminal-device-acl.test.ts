import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { createPierHub, type HubAuthPolicy } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createTerminalPlugin } from '../plugins/terminal/src/index.ts';

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const WsClient = daemonRequire('ws') as new (
  address: string,
  options?: { headers?: Record<string, string> },
) => WsSocketLike;

interface WsSocketLike {
  once(event: string, listener: (...args: unknown[]) => void): this;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

function connectWsExpectStatus(
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number }> {
  return new Promise((resolveStatus, reject) => {
    const ws = new WsClient(url, { headers });
    ws.once('open', () => {
      ws.close();
      reject(new Error(`Expected HTTP rejection for ${url}, but WebSocket upgraded`));
    });
    ws.once('unexpected-response', (_req, res) => {
      const response = res as { statusCode?: number; resume(): void };
      response.resume();
      ws.terminate();
      resolveStatus({ status: response.statusCode ?? 0 });
    });
    ws.once('error', () => {
      /* unexpected-response resolves the status */
    });
  });
}

function createFixtureAdapter(cwd: string): { adapter: Adapter; session: NativeSession } {
  const session: NativeSession = {
    nativeId: 'acl-main-1',
    cwd,
    title: 'ACL fixture session',
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup(id) {
      if (id !== session.nativeId) throw new PierError('session_not_found', 'Not found', 404);
      return session;
    },
    async read() {
      return { session, access: { mode: 'reply' }, messages: [] };
    },
    async send() {
      return { nativeId: session.nativeId };
    },
  };
  return { adapter, session };
}

async function readSseStatus(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 8_000,
): Promise<{ status: number; contentType: string; ready: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    const contentType = res.headers.get('content-type') ?? '';
    let ready = false;
    if (res.ok && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const read = await Promise.race([
          reader.read(),
          delay(500).then(() => ({ done: false, value: undefined })),
        ]);
        if (read.done) break;
        if (read.value) {
          const text = decoder.decode(read.value, { stream: true });
          if (text.includes('event: ready') || text.includes('"type":"ready"')) {
            ready = true;
            break;
          }
        }
      }
      await reader.cancel().catch(() => undefined);
    }
    return { status: res.status, contentType, ready };
  } finally {
    clearTimeout(timer);
  }
}

test(
  'P0-1 terminal local device ACL: tenant user denied on HTTP/SSE/WS, read-only session cannot bind PTY, admin and policy-free hubs allowed',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-term-acl-'));
    const stateDir = join(root, 'state');
    const workDir = join(root, 'workspace');
    const subDir = join(workDir, 'sub');
    const outsideDir = join(root, 'outside');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(subDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    // Central-host policy: the tenant user may interact with sessions and the
    // terminal resource layer, but is NEVER admitted to the hub's own local
    // device. This is the supported multi-tenant Hub shape from the audit.
    const policy: HubAuthPolicy = {
      async resolvePrincipal(req) {
        const auth = req.headers.authorization;
        if (auth === 'Bearer tenant-user-token') return { id: 'tenant-user', role: 'user' };
        if (auth === 'Bearer reader-token') return { id: 'reader', role: 'user' };
        return undefined;
      },
      async authorizeSession(principal, action) {
        if (principal.id === 'reader') return action === 'read';
        return true;
      },
      async authorizeResource(principal, action, ctx) {
        // Device-level write is the boundary that must reject ordinary tenants.
        if (ctx.resourceType === 'device') return false;
        // Terminal resource checks pass so the test proves the DEVICE ACL is
        // the layer that blocks (resource auth must not replace device auth).
        if (ctx.pluginId === 'terminal') return true;
        return false;
      },
    };

    const { adapter } = createFixtureAdapter(workDir);
    const hub = await createPierHub({
      stateDir,
      policy,
      bindings: [{ source: 'fixture', adapter }],
      plugins: [createTerminalPlugin({ shell: '/bin/sh' })],
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();

    const admin = new PierClient({ baseUrl, token: hub.masterToken });
    const userToken = 'tenant-user-token';
    const readerToken = 'reader-token';
    const apiPath = '/api/plugins/terminal/sessions';

    const sessions = await admin.list();
    const sessionId = sessions.sessions[0]!.id;

    // ---- Admin baseline: create + SSE stream succeed (201 / 200) ----------
    const adminCreate = await admin.requestJson<{
      terminal: { id: string };
      streamToken: string;
      wsTicket: string;
      wsPath: string;
    }>(apiPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: workDir, reuse: false }),
    });
    assert.equal(adminCreate.terminal.id.length > 10, true);
    const adminTermId = adminCreate.terminal.id;

    const adminSse = await readSseStatus(
      `${baseUrl}${apiPath}/${encodeURIComponent(adminTermId)}/stream`,
      { Authorization: `Bearer ${hub.masterToken}` },
    );
    assert.equal(adminSse.status, 200);
    assert.match(adminSse.contentType, /text\/event-stream/);
    assert.equal(adminSse.ready, true, 'admin SSE must receive the ready frame');

    // ---- Tenant user: HTTP create on the LOCAL device is 403 --------------
    const userCreateRes = await fetch(`${baseUrl}${apiPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ cwd: subDir, reuse: false }),
    });
    assert.equal(userCreateRes.status, 403);
    assert.match(await userCreateRes.text(), /device_access_denied|无权访问汇总中心本机设备/);

    // Session-bound create still hits the device ACL after session reply OK.
    const userBoundRes = await fetch(`${baseUrl}${apiPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ sessionId, cwd: workDir, reuse: false }),
    });
    assert.equal(userBoundRes.status, 403);

    // ---- Tenant user: SSE stream of an admin-owned term is 403 ------------
    const userSse = await readSseStatus(
      `${baseUrl}${apiPath}/${encodeURIComponent(adminTermId)}/stream`,
      { Authorization: `Bearer ${userToken}` },
      4_000,
    );
    assert.equal(userSse.status, 403);

    // ---- Tenant user: input to an admin-owned term is 403 -----------------
    const userInputRes = await fetch(
      `${baseUrl}${apiPath}/${encodeURIComponent(adminTermId)}/input`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ data: 'echo pwned\r' }),
      },
    );
    assert.equal(userInputRes.status, 403);

    // ---- Tenant user: WS upgrade with a freshly minted ticket is 403 -------
    // Resource-level manage is granted by the policy, so the ticket is minted;
    // the device ACL during upgrade must still reject the local device.
    const ticketRes = await fetch(
      `${baseUrl}${apiPath}/${encodeURIComponent(adminTermId)}/ws-ticket`,
      { method: 'POST', headers: { Authorization: `Bearer ${userToken}` } },
    );
    assert.equal(ticketRes.status, 200);
    const ticketBody = (await ticketRes.json()) as { ticket: string };
    const wsBase = baseUrl.replace(/^http/, 'ws') + '/api/plugins/terminal/ws';
    const wsReject = await connectWsExpectStatus(
      `${wsBase}?ticket=${encodeURIComponent(ticketBody.ticket)}`,
      { Origin: baseUrl },
    );
    assert.equal(wsReject.status, 403);

    // ---- Read-only session grant cannot open an interactive PTY -----------
    const readerBoundRes = await fetch(`${baseUrl}${apiPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${readerToken}` },
      body: JSON.stringify({ sessionId, reuse: false }),
    });
    assert.equal(readerBoundRes.status, 403);
    const readerBoundBody = (await readerBoundRes.json()) as {
      error?: { code?: string };
      code?: string;
    };
    assert.equal(readerBoundBody.error?.code ?? readerBoundBody.code, 'terminal_access_denied');

    // ---- Session-bound cwd must stay inside the session workdir ----------
    const cwdEscapeRes = await fetch(`${baseUrl}${apiPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hub.masterToken}`,
      },
      body: JSON.stringify({ sessionId, cwd: outsideDir, reuse: false }),
    });
    assert.equal(cwdEscapeRes.status, 403);
    const cwdEscapeBody = (await cwdEscapeRes.json()) as {
      error?: { code?: string };
      code?: string;
    };
    assert.equal(cwdEscapeBody.error?.code ?? cwdEscapeBody.code, 'terminal_cwd_mismatch');
  },
);

test(
  'P0-1 policy-free single-machine hub keeps admin terminal create/stream working',
  { timeout: 45_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-term-acl-local-'));
    const stateDir = join(root, 'state');
    const workDir = join(root, 'workspace');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(workDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    // No policy at all: the only credential is the local master token, which
    // authenticates as admin and must be fully admitted (single-user OSS mode).
    const hub = await createPierHub({
      stateDir,
      plugins: [createTerminalPlugin({ shell: '/bin/sh' })],
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();
    const admin = new PierClient({ baseUrl, token: hub.masterToken });

    const created = await admin.requestJson<{ terminal: { id: string } }>(
      '/api/plugins/terminal/sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: workDir, reuse: false }),
      },
    );
    assert.ok(created.terminal.id);

    const sse = await readSseStatus(
      `${baseUrl}/api/plugins/terminal/sessions/${encodeURIComponent(created.terminal.id)}/stream`,
      { Authorization: `Bearer ${hub.masterToken}` },
    );
    assert.equal(sse.status, 200);
    assert.equal(sse.ready, true);
  },
);
