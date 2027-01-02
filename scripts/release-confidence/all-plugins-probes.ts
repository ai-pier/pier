// Dimension A (Part 1: matters, files, git, terminal, preview, usage) & orchestrator
// for all 13 official workspace AI Pier plugins.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PierClient } from '../../packages/sdk/src/index.ts';
import {
  buildAllPluginsShare403Checks,
  probeBriefing,
  probeCaptain,
  probeCron,
  probeEval,
  probeNotify,
  probeScreen,
  probeSuccession,
  probeSync,
  probeWorld,
  type Share403Check,
} from './all-plugins-probes-ops.ts';
import { isPidAlive, waitForCondition } from './process-harness.ts';

export { buildAllPluginsShare403Checks, type Share403Check };

export const ALL_OFFICIAL_PLUGIN_PROBE_IDS = [
  'matters',
  'terminal',
  'preview',
  'usage',
  'files',
  'git',
  'screen',
  'cron',
  'notify',
  'sync',
  'succession',
  'world',
  'eval',
  'briefing',
  'captain',
  'standby',
] as const;

export type OfficialPluginId = (typeof ALL_OFFICIAL_PLUGIN_PROBE_IDS)[number];

export interface AllPluginsProbeContext {
  readonly baseUrl: string;
  readonly token: string;
  readonly api: PierClient;
  readonly projectDir: string;
  readonly leadSessionId: string;
  readonly workerSessionId: string;
  readonly loopbackPreviewUrl: string;
}

export interface PluginProbeOutcome {
  readonly pluginId: OfficialPluginId;
  readonly detail: string;
}

export interface AllPluginsFunctionalResult {
  readonly verifiedPluginIds: OfficialPluginId[];
  readonly outcomes: PluginProbeOutcome[];
  readonly matterId: string;
  readonly matterTitle: string;
}

export async function fetchPluginJson<T>(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; headers: Headers; data: T }> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${token}`);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, headers: res.headers, data: parsed as T };
}

async function probeMatters(
  ctx: AllPluginsProbeContext,
): Promise<{ matterId: string; matterTitle: string; detail: string }> {
  const matterTitle = 'All-13-Plugins E2E Matter';
  const created = await ctx.api.requestJson<{ id: string; title: string }>('/api/matters', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: matterTitle,
      summary: 'Verifies matter creation, coordinator binding, delegation, and ETag/304 caching.',
    }),
  });
  assert.equal(created.title, matterTitle);

  await ctx.api.requestJson(`/api/matters/${encodeURIComponent(created.id)}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: ctx.leadSessionId, role: 'coordinator' }),
  });
  await ctx.api.requestJson(`/api/matters/${encodeURIComponent(created.id)}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: ctx.workerSessionId, role: 'member' }),
  });

  const delegation = await ctx.api.requestJson<{
    id: string;
    status: string;
    doneWhen?: Array<{ text: string; checked: boolean }>;
  }>('/api/matters/delegations', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      matterId: created.id,
      supervisorSessionId: ctx.leadSessionId,
      childSessionId: ctx.workerSessionId,
      goal: 'Verify all 13 official plugins end-to-end',
      doneWhen: ['Functional probes pass', 'Web UI renders cleanly'],
    }),
  });
  assert.equal(delegation.status, 'active');
  assert.equal(delegation.doneWhen?.length, 2);

  const first = await fetchPluginJson<{
    matters: Array<{ id: string }>;
    bindings: Array<{ sessionId: string; role: string }>;
    delegations: Array<{ id: string }>;
  }>(ctx.baseUrl, ctx.token, '/api/matters/workspace');
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag && etag.length > 0, 'GET /api/matters/workspace must return an ETag');
  assert.ok(first.data.matters.some((m) => m.id === created.id));
  assert.ok(first.data.delegations.some((d) => d.id === delegation.id));

  const second = await fetch(`${ctx.baseUrl}/api/matters/workspace`, {
    headers: {
      authorization: `Bearer ${ctx.token}`,
      'if-none-match': etag,
    },
  });
  assert.equal(second.status, 304, 'GET /api/matters/workspace with matching ETag must return 304');
  await second.arrayBuffer();

  return {
    matterId: created.id,
    matterTitle,
    detail: `matter=${created.id}, delegation=${delegation.id}, ETag=${etag} -> 304`,
  };
}

async function probeFiles(ctx: AllPluginsProbeContext): Promise<string> {
  const qs = `sessionId=${encodeURIComponent(ctx.leadSessionId)}`;
  const tree = await fetchPluginJson<{ entries: Array<{ name: string; path: string }> }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/files/tree?${qs}`,
  );
  assert.equal(tree.status, 200);
  assert.ok(
    tree.data.entries.some((e) => e.name === 'README.md'),
    'files tree must list README.md',
  );

  const search = await fetchPluginJson<{ results: Array<{ relPath: string }> }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/files/search?${qs}&query=${encodeURIComponent('Release Confidence')}&mode=content`,
  );
  assert.equal(search.status, 200);
  assert.ok(
    search.data.results.some((m) => m.relPath.includes('README.md')),
    'files search must match README.md content',
  );

  const read = await fetchPluginJson<{ content: string; path: string }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/files/read?${qs}&path=${encodeURIComponent('README.md')}`,
  );
  assert.equal(read.status, 200);
  assert.match(read.data.content, /Release Confidence Workspace/);

  const probeRelPath = 'e2e-roundtrip/probe.txt';
  const probeContent = 'PIER_FILES_E2E_ROUNDTRIP_OK\n';
  const written = await fetchPluginJson<{ path: string; size: number }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/files/write',
    {
      method: 'PUT',
      body: JSON.stringify({
        sessionId: ctx.leadSessionId,
        path: probeRelPath,
        content: probeContent,
        createParents: true,
      }),
    },
  );
  assert.equal(written.status, 200);
  const diskContent = await readFile(join(ctx.projectDir, probeRelPath), 'utf8');
  assert.equal(diskContent, probeContent, 'written file must be persisted on disk');

  const traversal = await fetchPluginJson<unknown>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/files/read?${qs}&path=${encodeURIComponent('../../etc/passwd')}`,
  );
  assert.ok(
    traversal.status === 400 || traversal.status === 403,
    `path traversal must be blocked with 400/403, got ${traversal.status}`,
  );

  return `tree(${tree.data.entries.length}), search(${search.data.results.length}), write=ok, traversal=${traversal.status}`;
}

async function probeGit(ctx: AllPluginsProbeContext): Promise<string> {
  const dirtyMarker = 'export const allPluginsE2eDirty = 49;\n';
  await writeFile(join(ctx.projectDir, 'src.ts'), `export const ready = true;\n${dirtyMarker}`);

  const qs = `sessionId=${encodeURIComponent(ctx.leadSessionId)}`;
  const statusRes = await fetchPluginJson<{
    isGitRepo: boolean;
    staged: Array<{ path: string }>;
    unstaged: Array<{ path: string }>;
  }>(ctx.baseUrl, ctx.token, `/api/plugins/git/status?${qs}`);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.isGitRepo, true);
  const dirtyFiles = [...statusRes.data.staged, ...statusRes.data.unstaged];
  assert.ok(
    dirtyFiles.some((f) => f.path === 'src.ts'),
    'git status must report modified src.ts',
  );

  const diffRes = await fetchPluginJson<{ diff: string }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/git/diff?${qs}&file=${encodeURIComponent('src.ts')}`,
  );
  assert.equal(diffRes.status, 200);
  assert.ok(
    diffRes.data.diff.includes('allPluginsE2eDirty'),
    'git diff must contain the modified line',
  );

  const logRes = await fetchPluginJson<{ commits: Array<{ subject?: string; message?: string }> }>(
    ctx.baseUrl,
    ctx.token,
    `/api/plugins/git/log?${qs}&limit=5`,
  );
  assert.equal(logRes.status, 200);
  assert.ok(
    logRes.data.commits.some((c) =>
      `${c.subject ?? ''} ${c.message ?? ''}`.includes('chore: seed journey workspace'),
    ),
    'git log must include initial seed commit',
  );

  return `dirtyFiles=${dirtyFiles.length}, diffMatched=true, commits=${logRes.data.commits.length}`;
}

async function probeTerminal(ctx: AllPluginsProbeContext): Promise<string> {
  const created = await fetchPluginJson<{
    terminal: { id: string; pid?: number; status: string };
    streamToken: string;
  }>(ctx.baseUrl, ctx.token, '/api/plugins/terminal/sessions', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: ctx.leadSessionId,
      shell: '/bin/sh',
      cols: 80,
      rows: 24,
      reuse: false,
    }),
  });
  assert.equal(created.status, 201, `terminal create failed: ${JSON.stringify(created.data)}`);
  const termId = created.data.terminal.id;
  const termPid = created.data.terminal.pid;

  const streamAbort = new AbortController();
  const streamRes = await fetch(
    `${ctx.baseUrl}/api/plugins/terminal/sessions/${encodeURIComponent(termId)}/stream`,
    {
      headers: { authorization: `Bearer ${created.data.streamToken}` },
      signal: streamAbort.signal,
    },
  );
  assert.equal(streamRes.status, 200);
  assert.ok(streamRes.body, 'terminal SSE stream must have a readable body');

  let capturedOutput = '';
  const reader = streamRes.body.getReader();
  const decoder = new TextDecoder();
  const readLoop = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        capturedOutput += decoder.decode(value, { stream: true });
        if (capturedOutput.includes('PIER_TERM_E2E_OK')) {
          streamAbort.abort();
          break;
        }
      }
    } catch {
      // Expected AbortError once marker is observed.
    } finally {
      reader.releaseLock();
    }
  })();

  try {
    const inputRes = await fetchPluginJson<{ ok: boolean; bytes: number }>(
      ctx.baseUrl,
      ctx.token,
      `/api/plugins/terminal/sessions/${encodeURIComponent(termId)}/input`,
      {
        method: 'POST',
        body: JSON.stringify({ data: "printf 'PIER_TERM_%s_OK\\n' E2E\n" }),
      },
    );
    assert.equal(inputRes.status, 200);
    assert.equal(inputRes.data.ok, true);

    await waitForCondition(
      () => capturedOutput.includes('PIER_TERM_E2E_OK'),
      'terminal shell execution output PIER_TERM_E2E_OK in stream',
      10_000,
      50,
    );

    const resizeRes = await fetchPluginJson<{ ok: boolean; cols: number; rows: number }>(
      ctx.baseUrl,
      ctx.token,
      `/api/plugins/terminal/sessions/${encodeURIComponent(termId)}/resize`,
      {
        method: 'POST',
        body: JSON.stringify({ cols: 100, rows: 30 }),
      },
    );
    assert.equal(resizeRes.status, 200);
    assert.equal(resizeRes.data.ok, true);
    assert.equal(resizeRes.data.cols, 100);
    assert.equal(resizeRes.data.rows, 30);
  } finally {
    streamAbort.abort();
    await readLoop;
    const closed = await fetchPluginJson<{ closed: boolean }>(
      ctx.baseUrl,
      ctx.token,
      `/api/plugins/terminal/sessions/${encodeURIComponent(termId)}`,
      { method: 'DELETE' },
    );
    assert.equal(closed.status, 200);
    assert.equal(closed.data.closed, true);
  }

  const running = await fetchPluginJson<{ terminals: Array<{ id: string }> }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/terminal/sessions?includeExited=0',
  );
  assert.equal(running.status, 200);
  assert.equal(
    running.data.terminals.some((item) => item.id === termId),
    false,
    'closed terminal must not remain running',
  );
  if (typeof termPid === 'number' && termPid > 0) {
    await waitForCondition(() => !isPidAlive(termPid), `terminal pid ${termPid} exited`, 5_000, 50);
  }

  return `term=${termId}, echo=PIER_TERM_E2E_OK, resize=100x30, closed=true`;
}

async function probePreview(ctx: AllPluginsProbeContext): Promise<string> {
  const targets = await fetchPluginJson<{
    deviceId: string;
    targets: unknown[];
    sessions: unknown[];
  }>(ctx.baseUrl, ctx.token, '/api/plugins/preview/targets');
  assert.equal(targets.status, 200);
  assert.ok(Array.isArray(targets.data.targets));
  assert.ok(typeof targets.data.deviceId === 'string' && targets.data.deviceId.length > 0);

  const proxyOk = await fetchPluginJson<{
    status: number;
    bodyBase64: string;
  }>(ctx.baseUrl, ctx.token, '/api/plugins/preview/proxy', {
    method: 'POST',
    body: JSON.stringify({ url: ctx.loopbackPreviewUrl, method: 'GET' }),
  });
  assert.equal(proxyOk.status, 200, `preview proxy failed: ${JSON.stringify(proxyOk.data)}`);
  assert.equal(proxyOk.data.status, 200);
  const html = Buffer.from(proxyOk.data.bodyBase64, 'base64').toString('utf8');
  assert.ok(html.includes('PIER_PREVIEW_LOOPBACK_OK'), 'loopback preview body must match');

  for (const blockedUrl of ['http://169.254.169.254/latest/meta-data', 'file:///etc/passwd']) {
    const blocked = await fetchPluginJson<unknown>(
      ctx.baseUrl,
      ctx.token,
      '/api/plugins/preview/proxy',
      {
        method: 'POST',
        body: JSON.stringify({ url: blockedUrl, method: 'GET' }),
      },
    );
    assert.ok(
      blocked.status === 400 || blocked.status === 403,
      `SSRF/invalid URL (${blockedUrl}) must return 400/403, got ${blocked.status}`,
    );
  }

  return `targets=${targets.data.targets.length}, loopbackProxy=200, ssrfBlocked=400/403`;
}

async function probeUsage(ctx: AllPluginsProbeContext): Promise<string> {
  const summary = await fetchPluginJson<{ totals: Record<string, unknown>; groups: unknown[] }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/usage/summary',
  );
  assert.equal(summary.status, 200);
  assert.ok(summary.data.totals && typeof summary.data.totals === 'object');
  assert.ok(Array.isArray(summary.data.groups));

  const breakdown = await fetchPluginJson<{ totals: Record<string, unknown>; groups: unknown[] }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/usage/breakdown',
  );
  assert.equal(breakdown.status, 200);
  assert.ok(Array.isArray(breakdown.data.groups));

  const daily = await fetchPluginJson<{ buckets?: unknown[]; points?: unknown[]; range?: unknown }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/usage/timeseries?granularity=day',
  );
  assert.equal(daily.status, 200);
  assert.ok(
    Array.isArray(daily.data.buckets) || Array.isArray(daily.data.points) || daily.data.range,
    'usage timeseries must return structured data',
  );

  return `summary=200, breakdown=${breakdown.data.groups.length}, timeseries(day)=200`;
}

async function probeStandby(ctx: AllPluginsProbeContext): Promise<string> {
  const status = await fetchPluginJson<{
    policy: { enabled: boolean };
    activeDuties: unknown[];
  }>(ctx.baseUrl, ctx.token, '/api/plugins/standby/status');
  assert.equal(status.status, 200);
  assert.equal(typeof status.data.policy?.enabled, 'boolean');
  assert.ok(Array.isArray(status.data.activeDuties));

  const candidates = await fetchPluginJson<{ candidates: unknown[] }>(
    ctx.baseUrl,
    ctx.token,
    '/api/plugins/standby/candidates',
  );
  assert.equal(candidates.status, 200);
  assert.ok(Array.isArray(candidates.data.candidates));

  const initial = await fetchPluginJson<{
    policy: { revision: number; hysteresisMinutes: number };
  }>(ctx.baseUrl, ctx.token, '/api/plugins/standby/policy');
  assert.equal(initial.status, 200);
  const origHysteresis = initial.data.policy.hysteresisMinutes;
  const nextHysteresis = origHysteresis === 45 ? 35 : 45;

  const updated = await fetchPluginJson<{
    policy: { revision: number; hysteresisMinutes: number };
  }>(ctx.baseUrl, ctx.token, '/api/plugins/standby/policy', {
    method: 'PUT',
    body: JSON.stringify({
      hysteresisMinutes: nextHysteresis,
      expectedRevision: initial.data.policy.revision,
    }),
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.policy.hysteresisMinutes, nextHysteresis);

  const restored = await fetchPluginJson<{
    policy: { revision: number; hysteresisMinutes: number };
  }>(ctx.baseUrl, ctx.token, '/api/plugins/standby/policy', {
    method: 'PUT',
    body: JSON.stringify({
      hysteresisMinutes: origHysteresis,
      expectedRevision: updated.data.policy.revision,
    }),
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.policy.hysteresisMinutes, origHysteresis);

  return `status=200, candidates=${candidates.data.candidates.length}, policy roundtrip(${origHysteresis}->${nextHysteresis}->restored)`;
}

export async function runAllPluginsShare403Matrix(
  baseUrl: string,
  guestToken: string,
  leadSessionId: string,
): Promise<OfficialPluginId[]> {
  const checks = buildAllPluginsShare403Checks(leadSessionId);
  const verified: OfficialPluginId[] = [];
  for (const check of checks) {
    const res = await fetch(`${baseUrl}${check.path}`, {
      method: check.method,
      headers: {
        authorization: `Bearer ${guestToken}`,
        ...(check.body ? { 'content-type': 'application/json' } : {}),
      },
      ...(check.body ? { body: JSON.stringify(check.body) } : {}),
    });
    await res.arrayBuffer();
    assert.equal(
      res.status,
      403,
      `Read-only share guest must receive 403 for [${check.pluginId}] ${check.method} ${check.path}, got ${res.status}`,
    );
    verified.push(check.pluginId);
  }
  return verified;
}

export async function runAllPluginsFunctionalProbes(
  ctx: AllPluginsProbeContext,
): Promise<AllPluginsFunctionalResult> {
  const outcomes: PluginProbeOutcome[] = [];
  const mattersRes = await probeMatters(ctx);
  outcomes.push({ pluginId: 'matters', detail: mattersRes.detail });
  outcomes.push({ pluginId: 'files', detail: await probeFiles(ctx) });
  outcomes.push({ pluginId: 'git', detail: await probeGit(ctx) });
  outcomes.push({ pluginId: 'terminal', detail: await probeTerminal(ctx) });
  outcomes.push({ pluginId: 'preview', detail: await probePreview(ctx) });
  outcomes.push({ pluginId: 'usage', detail: await probeUsage(ctx) });
  outcomes.push({ pluginId: 'screen', detail: await probeScreen(ctx) });
  outcomes.push({ pluginId: 'cron', detail: await probeCron(ctx) });
  outcomes.push({ pluginId: 'notify', detail: await probeNotify(ctx) });
  outcomes.push({ pluginId: 'sync', detail: await probeSync(ctx) });
  outcomes.push({ pluginId: 'succession', detail: await probeSuccession(ctx) });
  outcomes.push({ pluginId: 'world', detail: await probeWorld(ctx) });
  outcomes.push({ pluginId: 'eval', detail: await probeEval(ctx) });
  outcomes.push({ pluginId: 'briefing', detail: await probeBriefing(ctx) });
  outcomes.push({ pluginId: 'captain', detail: await probeCaptain(ctx) });
  outcomes.push({ pluginId: 'standby', detail: await probeStandby(ctx) });

  return {
    verifiedPluginIds: outcomes.map((o) => o.pluginId),
    outcomes,
    matterId: mattersRes.matterId,
    matterTitle: mattersRes.matterTitle,
  };
}
