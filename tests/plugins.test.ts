import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { builtinPluginAliases, loadServerPlugins } from '../apps/daemon/src/plugins.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';

const run = promisify(execFile);
const cli = resolve('apps/daemon/src/cli.ts');
async function fixture(t: TestContext, plugins?: readonly PierPlugin[]) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-plugin-'));
  const hub = createPierHub({ stateDir, plugins, webRoot: resolve('apps/web/dist') });
  t.after(async () => {
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const baseUrl = await hub.listen();
  const api = new PierClient({ baseUrl, token: hub.masterToken });
  const homeDir = join(stateDir, 'home');
  const env = { HOME: homeDir, PIER_STATE_DIR: stateDir, PIER_PORT: new URL(baseUrl).port };
  const command = async (...args: string[]) =>
    (await run(process.execPath, [cli, ...args], { env: { ...process.env, ...env } })).stdout;
  const commandWithStderr = async (...args: string[]) =>
    run(process.execPath, [cli, ...args], { env: { ...process.env, ...env } });
  async function discover(access: string) {
    const mcp = new Client({ name: 'plugin-test', version: '1' });
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, 'mcp', '--access', access],
        env,
        stderr: 'pipe',
      }),
    );
    try {
      return (await mcp.listTools()).tools;
    } finally {
      await mcp.close();
    }
  }
  return { stateDir, homeDir, baseUrl, api, hub, env, command, commandWithStderr, discover };
}
test('empty Hub and real workspace have no plugin effects', async (t) => {
  const { stateDir, api, baseUrl, hub, command, discover } = await fixture(t);
  for (const [access, count] of [
    ['read', 7],
    ['read-write', 16],
  ] as const) {
    const tools = await discover(access);
    assert.equal(tools.length, count);
    assert.ok(tools.every((tool) => !tool.name.startsWith('matter')));
  }
  assert.deepEqual(await api.plugins(), []);
  assert.deepEqual(await api.pluginAgentTools('read-write'), []);
  await assert.rejects(() => new MattersClient(api).mattersWorkspace(), { status: 404 });
  assert.doesNotMatch(await command('skill', 'print'), /pier matter|matter_/);
  assert.doesNotMatch(await command('--help'), /\bmatter\b/);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  try {
    const page = await browser.newPage();
    const assets: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/api/plugins/')) assets.push(path);
    });
    const discovered = page.waitForResponse(
      (response) => response.url() === baseUrl + '/api/plugins' && response.ok(),
    );
    await page.goto(baseUrl + '/#token=' + encodeURIComponent(hub.masterToken));
    await discovered;
    await page.waitForSelector('aside.sidebar');
    assert.deepEqual(assets, []);
    assert.equal(await page.locator('[data-plugin]').count(), 0);
    assert.equal(existsSync(join(stateDir, 'matters.sqlite')), false);
  } finally {
    await browser.close();
  }
});
test('tool discovery preserves JSON Schema and enforces read mode, request validation and lifecycle', async (t) => {
  const schema = {
    type: 'object',
    properties: { n: { oneOf: [{ const: 2 }, { const: 3 }] } },
    required: ['n'],
    additionalProperties: false,
  };
  let closed = false;
  const { api, discover, hub } = await fixture(t, [
    {
      protocolVersion: 1,
      id: 'sample',
      name: 'Sample',
      server(host) {
        host.registerAgentTool({
          name: 'sample_lookup',
          title: 'Lookup',
          description: 'Lookup a number',
          access: 'read',
          inputSchema: schema,
          annotations: { readOnlyHint: true },
          handler: (args) => args,
        });
        host.registerAgentTool({
          name: 'sample_change',
          title: 'Change',
          description: 'Set a number',
          access: 'read-write',
          inputSchema: schema,
          handler: (args) => args,
        });
        return {
          close() {
            closed = true;
          },
        };
      },
    },
  ]);
  const tools = await discover('read');
  assert.equal(tools.length, 8);
  assert.deepEqual(tools.find((tool) => tool.name === 'sample_lookup')?.inputSchema, schema);
  assert.deepEqual(await api.callPluginAgentTool('sample_lookup', { n: 2 }, 'read'), { n: 2 });
  await assert.rejects(() => api.callPluginAgentTool('sample_lookup', { n: 1 }, 'read'), {
    status: 400,
  });
  await assert.rejects(() => api.callPluginAgentTool('sample_change', { n: 2 }, 'read'), {
    status: 403,
  });
  await assert.rejects(() => api.callPluginAgentTool('session_send', {}, 'read'), { status: 403 });
  await assert.rejects(
    () =>
      api.create('codex', '/tmp', 'test', randomUUID(), {
        pluginData: { sample: 'a'.repeat(65536) },
      }),
    { status: 400 },
  );
  await hub.close();
  assert.equal(closed, true);
});
test('installed plugin assets, restricted guest scope and read MCP discovery', async (t) => {
  const { api, hub, baseUrl, discover } = await fixture(t, [createMattersPlugin()]);
  const [summary] = await api.plugins();
  const before = (await api.list()).catalog!.revision;
  await new MattersClient(api).createMatter({ title: 'Revision check' });
  assert.ok((await api.list()).catalog!.revision > before);
  assert.equal(summary.capabilities.mcpTools, 9);
  assert.equal(summary.web?.entryUrl, '/api/plugins/matters/web/entry.js');
  const pluginsRes = await fetch(baseUrl + '/api/plugins', {
    headers: { authorization: 'Bearer ' + hub.masterToken },
  });
  assert.equal(pluginsRes.status, 200);
  const adminCookie = (pluginsRes.headers.get('set-cookie') ?? '').split(';', 1)[0];
  assert.match(adminCookie, /^pier_assets=admin\.\d+\.[a-f0-9]{64}$/);
  for (const [url, type] of [
    [summary.web!.entryUrl, 'text/javascript'],
    [summary.web!.cssUrl!, 'text/css'],
  ]) {
    assert.equal((await fetch(baseUrl + url)).status, 401);
    const res = await fetch(baseUrl + url, {
      headers: { authorization: 'Bearer ' + hub.masterToken },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), type + '; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    await res.arrayBuffer();
    const cookieRes = await fetch(baseUrl + url, { headers: { cookie: adminCookie } });
    assert.equal(cookieRes.status, 200);
    assert.equal(cookieRes.headers.get('content-type'), type + '; charset=utf-8');
    await cookieRes.arrayBuffer();
  }
  const guest = new PierClient({ baseUrl, token: hub.issueSessionGrant('fixture').token });
  for (const path of [
    '/api/plugins',
    '/api/agent/tools',
    summary.web!.entryUrl,
    summary.web!.cssUrl!,
    '/api/matters/workspace',
  ]) {
    await assert.rejects(() => guest.requestJson(path), { status: 403 });
  }
  await assert.rejects(() => api.requestJson('/api/plugins/missing/web/entry.js'), { status: 404 });
  const tools = await discover('read');
  assert.equal(tools.length, 9);
  assert.deepEqual(
    tools
      .map((t) => t.name)
      .filter((n) => n.startsWith('matter'))
      .sort(),
    ['matter_context', 'matters_list'],
  );
});
test('plugin management persists module options, survives missing modules and installs isolated tarballs', async (t) => {
  const { command, commandWithStderr, stateDir, env } = await fixture(t);
  const file = join(stateDir, 'sample.mjs');
  await writeFile(
    file,
    `export default {id:'sample',name:'Sample',protocolVersion:1,skill:'Sample playbook',cli({program,output,options}){program.command('sample').action(()=>output(options.value))}}`,
  );
  await command('plugin', 'add', file, '--options', '{"value":42}');
  assert.equal(JSON.parse(await command('sample')), 42);
  assert.match(await command('skill', 'print'), /Sample playbook/);
  assert.equal(JSON.parse(await command('plugin', 'list')).entries[0].id, 'sample');
  await rm(file);
  const brokenHelp = await commandWithStderr('--help');
  assert.match(brokenHelp.stderr, /Cannot load PierPlugin/);
  await assert.rejects(() => command('sample'), /Cannot load PierPlugin/);
  await command('plugin', 'remove', 'sample');
  const archive = resolve(
    'dist/packages/ai-pier-plugin-matters-' +
      (process.env.PIER_PACKAGE_VERSION ?? '0.1.0') +
      '.tgz',
  );
  if (existsSync(archive)) {
    await command('plugin', 'add', archive);
    const plugins = await loadServerPlugins(stateDir, env);
    assert.equal(plugins[0].id, 'matters');
    assert.match(await command('matter', '--help'), /dispatch/);
    assert.match(await command('skill', 'print'), /pier matter note/);
    const embedded = await fixture(t, plugins);
    assert.equal((await embedded.api.pluginAgentTools('read-write')).length, 9);
    const client = new MattersClient(embedded.api);
    const root = await client.createMatter({ title: 'Root' });
    assert.equal((await client.getMatter(root.id)).matter.id, root.id);
    await command('plugin', 'remove', archive);
  }
  await writeFile(
    join(stateDir, 'package.json'),
    JSON.stringify({
      name: 'pier-demo',
      version: '1.0.0',
      type: 'module',
      main: 'demo.js',
      files: ['demo.js'],
    }),
  );
  await writeFile(
    join(stateDir, 'demo.js'),
    "export default {protocolVersion:1,id:'demo',name:'Demo'}",
  );
  await run('npm', ['pack', '--quiet', '--ignore-scripts'], { cwd: stateDir });
  const tarball = join(stateDir, 'pier-demo-1.0.0.tgz');
  await command('plugin', 'add', tarball);
  assert.equal((await loadServerPlugins(stateDir, env))[0].id, 'demo');
  await command('plugin', 'remove', tarball);
  assert.deepEqual(JSON.parse(await command('plugin', 'list')).entries, []);
  assert.doesNotMatch(await command('skill', 'print'), /pier matter note/);
});

test('plugin add/remove auto-refreshes only already-installed local Skills and skill status detects drift', async (t) => {
  const { stateDir, homeDir, command, commandWithStderr } = await fixture(t);
  const agentsSkill = join(homeDir, '.agents/skills/ai-pier/SKILL.md');
  const claudeSkill = join(homeDir, '.claude/skills/ai-pier/SKILL.md');
  const codexSkill = join(homeDir, '.codex/skills/ai-pier/SKILL.md');

  // 1. Before install, skill status reports not upToDate and none installed
  const beforeStatus = JSON.parse(await command('skill', 'status')) as {
    upToDate: boolean;
    current: { cli: string; plugins: string[]; marker: string };
    targets: Array<{ target: string; path: string; installed: boolean; upToDate: boolean }>;
  };
  assert.equal(beforeStatus.upToDate, false);
  assert.deepEqual(beforeStatus.current.plugins, []);
  assert.ok(beforeStatus.targets.every((entry) => !entry.installed));

  // 2. Install ONLY --target agents (do NOT install claude or codex)
  await command('skill', 'install', '--target', 'agents');
  assert.equal(existsSync(agentsSkill), true);
  assert.equal(existsSync(claudeSkill), false);
  assert.equal(existsSync(codexSkill), false);
  const baseBody = await readFile(agentsSkill, 'utf8');
  assert.match(baseBody, /^---\nname: ai-pier/m);
  assert.match(baseBody, /<!-- pier-skill: cli=\S+ plugins=none -->/);
  assert.match(baseBody, /Keeping this Skill up to date/);
  const installedStatus = JSON.parse(await command('skill', 'status')) as {
    upToDate: boolean;
    targets: Array<{ target: string; installed: boolean; upToDate: boolean }>;
  };
  assert.equal(installedStatus.upToDate, true);
  assert.equal(installedStatus.targets.find((item) => item.target === 'agents')?.upToDate, true);

  // 3. Adding a plugin with skill auto-refreshes ONLY agentsSkill and never creates claude/codex dirs
  const pluginFile = join(stateDir, 'sync-sample.mjs');
  await writeFile(
    pluginFile,
    `export default {protocolVersion:1,id:'sync-sample',name:'Sync Sample',version:'1.2.3',skill:'## Sync Sample Section\\nUse pier sync-sample.'};`,
  );
  const addRun = await commandWithStderr('plugin', 'add', pluginFile);
  const addJson = JSON.parse(addRun.stdout) as { skillsRefreshed: string[] };
  assert.deepEqual(addJson.skillsRefreshed, [agentsSkill]);
  assert.match(addRun.stderr, /已自动同步本地 Skill/);
  assert.equal(existsSync(claudeSkill), false);
  assert.equal(existsSync(codexSkill), false);
  const afterAddBody = await readFile(agentsSkill, 'utf8');
  assert.match(afterAddBody, /## Sync Sample Section/);
  assert.match(afterAddBody, /<!-- pier-skill: cli=\S+ plugins=sync-sample@1\.2\.3 -->/);
  const afterAddStatus = JSON.parse(await command('skill', 'status')) as {
    upToDate: boolean;
    current: { plugins: string[] };
  };
  assert.equal(afterAddStatus.upToDate, true);
  assert.deepEqual(afterAddStatus.current.plugins, ['sync-sample@1.2.3']);

  // 4. Stale fingerprint is detected by `pier skill status`
  await writeFile(
    agentsSkill,
    afterAddBody.replace(/<!-- pier-skill:[^>]+-->/, '<!-- pier-skill: cli=0.0.1 plugins=none -->'),
  );
  const staleStatus = JSON.parse(await command('skill', 'status')) as { upToDate: boolean };
  assert.equal(staleStatus.upToDate, false);

  // 5. Removing the plugin auto-refreshes agentsSkill (strips plugin section & updates fingerprint) without creating other dirs
  const removeRun = await commandWithStderr('plugin', 'remove', 'sync-sample');
  const removeJson = JSON.parse(removeRun.stdout) as { skillsRefreshed: string[] };
  assert.deepEqual(removeJson.skillsRefreshed, [agentsSkill]);
  assert.match(removeRun.stderr, /已自动同步本地 Skill/);
  assert.equal(existsSync(claudeSkill), false);
  assert.equal(existsSync(codexSkill), false);
  const afterRemoveBody = await readFile(agentsSkill, 'utf8');
  assert.doesNotMatch(afterRemoveBody, /## Sync Sample Section/);
  assert.match(afterRemoveBody, /<!-- pier-skill: cli=\S+ plugins=none -->/);
  const afterRemoveStatus = JSON.parse(await command('skill', 'status')) as { upToDate: boolean };
  assert.equal(afterRemoveStatus.upToDate, true);
});

test('builtinPluginAliases registers all 8 official plugins without core coupling', async () => {
  assert.deepEqual(builtinPluginAliases, {
    matters: '@ai-pier/plugin-matters',
    terminal: '@ai-pier/plugin-terminal',
    preview: '@ai-pier/plugin-preview',
    usage: '@ai-pier/plugin-usage',
    files: '@ai-pier/plugin-files',
    git: '@ai-pier/plugin-git',
    screen: '@ai-pier/plugin-screen',
    cron: '@ai-pier/plugin-cron',
  });
});

test('the base packages and workspace remain independent of the reference plugin', async () => {
  const roots = [
    'packages/core/src',
    'packages/sdk/src',
    'packages/hub/src',
    'apps/daemon/src',
    'apps/web/src',
    'packages/react/src',
    'packages/vue/src',
  ];
  for (const dir of roots) {
    for (const file of await readdir(dir, { recursive: true })) {
      if (!/\.(ts|tsx|css)$/.test(file) || file.startsWith('docs-site/')) continue;
      const path = join(dir, file);
      const source = await readFile(path, 'utf8');
      const lines = source
        .split('\n')
        .filter((line) => /\bmatter|Matter|pier-matter|事项/i.test(line));
      if (dir === 'apps/daemon/src' && file === 'plugins.ts')
        assert.deepEqual(
          lines.map((line) => line.trim()),
          ["matters: '@ai-pier/plugin-matters',"],
        );
      else assert.equal(lines.length, 0, path);
    }
  }
});
