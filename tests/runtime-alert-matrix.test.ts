import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  normalizeSourceIssueSeverity,
  type Adapter,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { createRuntimeManagement } from '../apps/daemon/src/runtime-management.ts';

function session(nativeId: string, title: string): NativeSession {
  return {
    nativeId,
    title,
    cwd: '/tmp',
    updatedAt: '2026-12-18T00:00:00Z',
    activity: { state: 'idle' },
  };
}

function adapter(
  agent: string,
  options: { sessions?: NativeSession[]; issue?: PierError } = {},
): Adapter {
  const sessions = options.sessions ?? [];
  return {
    agent,
    async list(reportIssue) {
      if (options.issue) reportIssue?.(options.issue);
      return sessions;
    },
    async lookup(id) {
      return sessions.find((item) => item.nativeId === id) ?? sessions[0] ?? session('x', 'x');
    },
    async read() {
      return { session: sessions[0] ?? session('x', 'x'), messages: [], access: { mode: 'reply' } };
    },
    async send() {
      return { nativeId: sessions[0]?.nativeId ?? 'x' };
    },
  };
}

/**
 * Five-plus runtimes with exactly one healthy source and the rest missing their
 * optional CLI. The matrix pins the P2/P1 contract end to end: catalog issues
 * keep severity over HTTP, and runtime-management attaches warnings/errors to
 * the correct built-in row.
 */
test('partial runtime matrix: missing CLIs are warnings, degradation is error, rows associate', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-alert-matrix-'));
  const state = join(root, 'state');
  await mkdir(state, { recursive: true, mode: 0o700 });
  await chmod(state, 0o700);
  const journal = new SendJournal(state);
  t.after(async () => {
    journal.close();
    await rm(root, { recursive: true, force: true });
  });

  const missingCli = (agent: string) =>
    new PierError(
      'cli_not_installed',
      `未检测到本机 ${agent} CLI，安装后即可使用。`,
      503,
      'warning',
    );

  const bindings = [
    {
      source: 'codex-profile',
      adapter: adapter('codex', { sessions: [session('codex-1', 'Codex 会话')] }),
    },
    { source: 'claude-profile', adapter: adapter('claude', { issue: missingCli('Claude Code') }) },
    { source: 'agy-profile', adapter: adapter('agy', { issue: missingCli('Agy') }) },
    { source: 'pi-profile', adapter: adapter('pi', { issue: missingCli('Pi') }) },
    { source: 'zcode-profile', adapter: adapter('zcode', { issue: missingCli('ZCode') }) },
    {
      source: 'gemini-profile',
      adapter: adapter('acp-gemini', { issue: missingCli('Gemini CLI') }),
    },
    {
      source: 'opencode-profile',
      adapter: adapter('acp-opencode', {
        sessions: [session('oc-1', 'OpenCode 会话')],
        issue: new PierError('source_timeout', 'OpenCode 目录扫描超时。', 504),
      }),
    },
  ];

  const service = new PierService(bindings, () => true);
  const managementEnv = { ...process.env };
  delete managementEnv.PIER_RUNTIME_CONFIG;
  const runtimeManagement = await createRuntimeManagement({
    state,
    env: managementEnv,
    liveIssues: () => service.lastCatalogIssues(),
  });
  const app = buildServer({ service, journal, runtimeManagement });
  t.after(() => app.close());

  const sessionsResponse = await app.inject({
    method: 'GET',
    url: '/api/sessions',
    headers: { authorization: 'Bearer ' + journal.token },
  });
  assert.equal(sessionsResponse.statusCode, 200, sessionsResponse.body);
  const catalog = sessionsResponse.json() as {
    sessions: Array<{ agent: string }>;
    issues: Array<{ agent: string; code: string; severity?: 'warning' | 'error' }>;
  };

  // The single healthy runtime plus the P1-degraded runtime still expose history.
  assert.ok(catalog.sessions.some((item) => item.agent === 'codex'));
  assert.ok(catalog.sessions.some((item) => item.agent === 'acp-opencode'));

  const byAgent = new Map(catalog.issues.map((issue) => [issue.agent, issue]));
  for (const agent of ['claude', 'agy', 'pi', 'zcode', 'acp-gemini']) {
    const issue = byAgent.get(agent);
    assert.ok(issue, `missing-CLI issue for ${agent}`);
    assert.equal(issue?.code, 'cli_not_installed');
    assert.equal(issue?.severity, 'warning');
  }
  const degraded = byAgent.get('acp-opencode');
  assert.equal(degraded?.code, 'source_timeout');
  // Older producers omit severity; the canonical-code default still classifies P1 as error.
  assert.equal(normalizeSourceIssueSeverity(degraded?.code ?? '', degraded?.severity), 'error');
  // Codex is fully healthy and must not carry any issue.
  assert.ok(!byAgent.has('codex'));

  const managementResponse = await app.inject({
    method: 'GET',
    url: '/api/runtime-management',
    headers: { authorization: 'Bearer ' + journal.token },
  });
  assert.equal(managementResponse.statusCode, 200, managementResponse.body);
  const management = managementResponse.json() as {
    entries: Array<{
      id: string;
      issue?: { code?: string; severity?: string; origin?: string };
    }>;
  };
  const rowById = new Map(management.entries.map((entry) => [entry.id, entry]));

  for (const id of ['claude', 'agy', 'pi', 'zcode', 'gemini']) {
    const row = rowById.get(id);
    assert.ok(row, `runtime row ${id}`);
    assert.equal(row?.issue?.code, 'cli_not_installed', `row ${id} issue`);
    assert.equal(row?.issue?.severity, 'warning', `row ${id} severity`);
    assert.equal(row?.issue?.origin, 'catalog');
  }
  const opencodeRow = rowById.get('opencode');
  assert.equal(opencodeRow?.issue?.code, 'source_timeout');
  assert.equal(opencodeRow?.issue?.severity, 'error');
  assert.equal(opencodeRow?.issue?.origin, 'catalog');
  assert.equal(rowById.get('codex')?.issue, undefined);
});

test('a concrete load failure stays red and is not downgraded by a catalog warning on the same row', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-alert-precedence-'));
  const state = join(root, 'state');
  await mkdir(state, { recursive: true, mode: 0o700 });
  await chmod(state, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));

  const missingModule = join(root, 'missing-runtime.mjs');
  await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: missingModule }]));
  const handle =
    'unresolved-' + createHash('sha1').update(missingModule).digest('hex').slice(0, 12);

  const env = { ...process.env };
  delete env.PIER_RUNTIME_CONFIG;
  const management = await createRuntimeManagement({
    state,
    env,
    liveIssues: () => [
      {
        agent: handle,
        code: 'cli_not_installed',
        message: '未检测到本机 CLI。',
        severity: 'warning' as const,
      },
    ],
  });
  const inventory = await management(undefined, []);
  const row = inventory.entries.find((entry) => entry.id === handle);
  assert.ok(row, 'the broken runtime row must be present');
  assert.equal(row?.issue?.origin, 'load');
  assert.equal(row?.issue?.severity, 'error');
  assert.equal(row?.issue?.code, undefined);
});
