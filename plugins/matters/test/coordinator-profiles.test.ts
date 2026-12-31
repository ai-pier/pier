import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Command } from 'commander';
import { chromium } from 'playwright';
import type { Adapter, NativeDetail, PierMcpAccess, ReplySettings } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { PierClient } from '@ai-pier/sdk';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { ProviderStore } from '../../../apps/daemon/src/provider-store.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { pickPierSelectOption } from '../../../tests/helpers/pier-select.ts';
import { registerStarterTemplatesCli } from '../src/cli-templates.ts';
import { createMattersPlugin, MattersClient, matterTools } from '../src/index.ts';

const coordinator = { agent: 'lead', provider: 'gateway', model: 'alpha', effort: 'high' };
const work = { agent: 'worker', provider: 'native', model: 'task' };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-coordinator-profiles-'));
  const launches: Array<ReplySettings & { agent: string; pierMcp?: PierMcpAccess }> = [];
  function adapter(agent: string): Adapter {
    const sessions = new Map<string, NativeDetail>();
    return {
      agent,
      supportsPierMcp: agent === 'lead',
      supportedWireApis: ['openai-responses'],
      async permissionModes() {
        return ['full-access', 'read-only'].map((id) => ({ id, label: id, description: id }));
      },
      async createModels() {
        const ids = agent === 'worker' ? ['task', 'parent-only'] : [];
        return { models: ids.map((id) => ({ id, name: id, efforts: [] })) };
      },
      list: async () => [...sessions.values()].map((s) => s.session),
      lookup: async (id) => sessions.get(id)!.session,
      read: async (id) => sessions.get(id)!,
      async create(cwd, text, _images, settings, options) {
        const nativeId = randomUUID();
        launches.push({ agent, ...settings, pierMcp: options?.pierMcp });
        sessions.set(nativeId, {
          session: {
            nativeId,
            cwd,
            title: agent,
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
          },
          access: { mode: 'reply' },
          messages: [{ id: randomUUID(), role: 'user', text }],
          replySelection: settings,
        });
        return { nativeId, turnId: randomUUID() };
      },
      send: async (nativeId) => ({ nativeId }),
    };
  }
  const service = new PierService(
    ['worker', 'lead', 'other'].map((id) => ({ adapter: adapter(id), source: dir })),
    () => true,
  );
  const journal = new SendJournal(dir);
  const providers = new ProviderStore(dir, {});
  providers.registerExtension('test-models', {
    providers: [
      {
        id: 'gateway',
        label: 'Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9/v1',
        agents: ['lead'],
        listModels: async () =>
          ['alpha', 'beta'].map((id) => ({ id, efforts: [{ id: 'high', description: 'High' }] })),
      },
    ],
  });
  const server = buildServer({
    service,
    journal,
    providers,
    plugins: [createMattersPlugin()],
    webRoot: resolve('apps/web/dist'),
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const client = new MattersClient(api);
  await client.updateExperimentalSettings({
    enabled: true,
    dispatchProfiles: { coordinator, work },
  });
  return { api, client, dir, launches, baseUrl, token: journal.token };
}

test('CLI, MCP and HTTP apply profiles only to new coordinators', async (t) => {
  const { api, client, dir, launches } = await fixture(t);
  const command = new Command('matter');
  registerStarterTemplatesCli(
    command,
    () => client,
    () => {},
  );
  await command.parseAsync(['start', 'CLI', '--cold-start', '--cwd', dir], { from: 'user' });
  assert.deepEqual(launches.at(-1), { ...coordinator, pierMcp: 'read-write' });

  const bootstrap = matterTools.find((tool) => tool.name === 'matter_bootstrap')!;
  await bootstrap.handler(
    { title: 'MCP', cwd: dir, prompt: 'Start', settings: { model: 'beta' } },
    {
      access: 'read-write',
      request: ({ method, url, payload }) =>
        api.requestJson(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
    },
  );
  assert.deepEqual(launches.at(-1), {
    agent: 'lead',
    provider: 'gateway',
    model: 'beta',
    pierMcp: 'read-write',
  });

  const input = { title: 'HTTP', cwd: dir, prompt: 'Start' };
  await client.bootstrapMatter({
    ...input,
    settings: { provider: 'gateway', permissionMode: 'full-access' },
    provider: 'native',
    permissionMode: 'read-only',
    pierMcp: 'read',
  });
  assert.deepEqual(launches.at(-1), {
    agent: 'lead',
    provider: 'native',
    permissionMode: 'read-only',
    pierMcp: 'read',
  });
  const existing = await client.bootstrapMatter({ ...input, agent: 'worker' });
  assert.deepEqual(launches.at(-1), { agent: 'worker', pierMcp: undefined });
  assert.ok(existing.coordinatorSessionId);
  const count = launches.length;
  const promoted = await client.bootstrapMatter({
    title: 'Promote',
    coordinatorSessionId: existing.coordinatorSessionId,
  });
  assert.equal(promoted.binding?.sessionId, existing.coordinatorSessionId);
  assert.equal(promoted.binding?.role, 'coordinator');
  await client.bootstrapMatter({ title: 'Empty' });
  await assert.rejects(client.bootstrapMatter({ title: 'Empty', fallbackAgent: 'worker' }), {
    status: 400,
  });
  assert.equal(launches.length, count);

  await client.updateExperimentalSettings({ enabled: false });
  await client.bootstrapMatter({ ...input, fallbackAgent: 'other' });
  assert.deepEqual(launches.at(-1), { agent: 'other', pierMcp: undefined });
  await client.bootstrapMatter(input);
  assert.deepEqual(launches.at(-1), { agent: 'worker', pierMcp: undefined });
});

test('Web distinguishes the current runtime from a manual coordinator choice', async (t) => {
  const { api, dir, launches, baseUrl, token } = await fixture(t);
  const seed = await api.create('worker', dir, 'Standalone', randomUUID());
  assert.equal(launches.at(-1)?.agent, 'worker');
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(`${baseUrl}/#token=${encodeURIComponent(token)}`);
    await page.locator(`[data-session-id="${seed.sessionId}"]`).first().click();
    for (const manual of [false, true]) {
      await page.getByTestId('create-matter-btn').click();
      const drawer = page.getByTestId('matter-drawer');
      await drawer.getByTestId('matter-create-title').fill(manual ? 'Override' : 'Default');
      await drawer.getByTestId('matter-bootstrap-launch-toggle').check();
      if (manual) {
        await pickPierSelectOption(page, drawer.getByTestId('matter-bootstrap-agent'), 'worker');
      }
      const pending = page.waitForResponse('**/api/matters/bootstrap');
      await drawer.getByTestId('matter-create-submit').click();
      const response = await pending;
      assert.equal(response.status(), 200, await response.text());
      const payload = response.request().postDataJSON();
      assert.equal(payload.agent, manual ? 'worker' : undefined);
      assert.equal(payload.fallbackAgent, manual ? undefined : 'worker');
      assert.deepEqual(
        launches.at(-1),
        manual
          ? { agent: 'worker', pierMcp: undefined }
          : { ...coordinator, pierMcp: 'read-write' },
      );
      await drawer.waitFor({ state: 'detached' });
    }
  } finally {
    await browser.close();
  }
});

test('child coordinators retain mode permissions, overrides and mode fallback', async (t) => {
  const { client, dir, launches } = await fixture(t);
  const lead = await client.bootstrapMatter({
    title: 'Parent',
    cwd: dir,
    prompt: 'Coordinate',
    agent: 'worker',
    provider: 'native',
    model: 'parent-only',
    policy: { defaultPermissionMode: 'full-access' },
  });
  const input = {
    matterId: lead.matter.id,
    supervisorSessionId: lead.coordinatorSessionId,
    childRole: 'coordinator' as const,
    goal: 'Check',
    text: 'Check',
  };
  const plan = await client.dispatchMatterSession({
    ...input,
    mode: 'plan',
    settings: { permissionMode: 'full-access' },
    pierMcp: 'read-write',
  });
  assert.equal(plan.delegation?.dispatchMode, 'plan');
  assert.deepEqual(launches.at(-1), {
    ...coordinator,
    permissionMode: 'read-only',
    pierMcp: 'read',
  });
  await assert.rejects(
    client.dispatchMatterSession({
      ...input,
      supervisorSessionId: plan.receipt.sessionId,
      settings: { permissionMode: 'full-access' },
    }),
    { code: 'permission_ceiling_exceeded' },
  );

  const other = { agent: 'other', permissionMode: 'full-access', pierMcp: undefined };
  await client.dispatchMatterSession({ ...input, agent: 'other' });
  assert.deepEqual(launches.at(-1), other);
  await client.dispatchMatterSession({ ...input, childRole: 'member', role: 'coordinator' });
  assert.deepEqual(launches.at(-1), { ...work, permissionMode: 'full-access', pierMcp: undefined });
  await client.updateExperimentalSettings({
    dispatchProfiles: { coordinator: { agent: 'other' } },
  });
  await client.dispatchMatterSession(input);
  assert.deepEqual(launches.at(-1), other);
  await client.updateExperimentalSettings({
    dispatchProfiles: { coordinator: {}, fast: coordinator },
  });
  await client.dispatchMatterSession({ ...input, mode: 'fast' });
  assert.deepEqual(launches.at(-1), {
    ...coordinator,
    permissionMode: 'full-access',
    pierMcp: 'read-write',
  });
});
