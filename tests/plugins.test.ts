import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createPierHub, normalizePublicBasePath } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { runNpm } from '../apps/daemon/src/npm-command.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import {
  addPluginEntries,
  builtinPluginAliases,
  loadServerPlugins,
  loadServerPluginsIsolated,
} from '../apps/daemon/src/plugins.ts';
import { NodePluginRuntime } from '../apps/daemon/src/node-plugin-runtime.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';

const run = promisify(execFile);
const cli = resolve('apps/daemon/src/cli.ts');
async function fixture(t: TestContext, plugins?: readonly PierPlugin[]) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-plugin-'));
  const hub = await createPierHub({ stateDir, plugins, webRoot: resolve('apps/web/dist') });
  t.after(async () => {
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const baseUrl = await hub.listen();
  const api = new PierClient({ baseUrl, token: hub.masterToken });
  const homeDir = join(stateDir, 'home');
  const env = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
    PIER_PORT: new URL(baseUrl).port,
  };
  const command = async (...args: string[]) =>
    (await run(process.execPath, [cli, ...args], { env: { ...process.env, ...env } })).stdout;
  const commandWithStderr = async (...args: string[]) =>
    run(process.execPath, [cli, ...args], { env: { ...process.env, ...env } });
  async function discover(access: string, toolsMode?: 'compact' | 'full') {
    const mcp = new Client({ name: 'plugin-test', version: '1' });
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, 'mcp', '--access', access, ...(toolsMode ? ['--tools', toolsMode] : [])],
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
  for (const [access, compactCount, fullCount] of [
    ['read', 7, 9],
    ['read-write', 11, 21],
  ] as const) {
    const tools = await discover(access);
    assert.equal(tools.length, compactCount);
    assert.ok(tools.every((tool) => !tool.name.startsWith('matter')));
    const fullTools = await discover(access, 'full');
    assert.equal(fullTools.length, fullCount);
    assert.ok(fullTools.every((tool) => !tool.name.startsWith('matter')));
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
  const tools = await discover('read', 'full');
  assert.equal(tools.length, 10);
  assert.deepEqual(tools.find((tool) => tool.name === 'sample_lookup')?.inputSchema, schema);
  const compactTools = await discover('read');
  assert.equal(compactTools.length, 7);
  assert.equal(
    compactTools.some((tool) => tool.name === 'sample_lookup'),
    false,
  );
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
  assert.equal(summary.capabilities.mcpTools, 37);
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
  const guest = new PierClient({
    baseUrl,
    token: (await hub.issueSessionGrant('fixture')).token,
  });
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
  const compactTools = await discover('read');
  assert.equal(compactTools.length, 10);
  assert.deepEqual(
    compactTools
      .map((t) => t.name)
      .filter((n) => n.startsWith('matter'))
      .sort(),
    ['matter_context', 'matter_delegations', 'matters_list'],
  );
  const tools = await discover('read', 'full');
  assert.equal(tools.length, 23);
  assert.deepEqual(
    tools
      .map((t) => t.name)
      .filter((n) => n.startsWith('matter'))
      .sort(),
    [
      'matter_context',
      'matter_context_pack_get',
      'matter_delegations',
      'matter_directory_calls',
      'matter_directory_list',
      'matter_global_memory_get',
      'matter_global_memory_list',
      'matter_intake_candidates',
      'matter_native_groups_list',
      'matter_preset_list',
      'matter_preset_preview',
      'matter_progress',
      'matter_templates',
      'matters_list',
    ],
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
    assert.match(await command('skill', 'print'), /pier-matters/);
    assert.match(await command('skill', 'print'), /pier matter start/);
    assert.doesNotMatch(await command('skill', 'print'), /Playbook 0: Zero-Friction Bootstrap/);
    const embedded = await fixture(t, plugins);
    assert.equal((await embedded.api.pluginAgentTools('read-write')).length, 37);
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
  await runNpm(['pack', '--quiet', '--ignore-scripts'], { cwd: stateDir });
  const tarball = join(stateDir, 'pier-demo-1.0.0.tgz');
  await command('plugin', 'add', tarball);
  assert.equal((await loadServerPlugins(stateDir, env))[0].id, 'demo');
  await command('plugin', 'remove', tarball);
  assert.deepEqual(JSON.parse(await command('plugin', 'list')).entries, []);
  assert.doesNotMatch(await command('skill', 'print'), /pier matter start/);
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

test('builtinPluginAliases registers all official plugins without core coupling', async () => {
  assert.deepEqual(builtinPluginAliases, {
    matters: '@ai-pier/plugin-matters',
    terminal: '@ai-pier/plugin-terminal',
    preview: '@ai-pier/plugin-preview',
    usage: '@ai-pier/plugin-usage',
    files: '@ai-pier/plugin-files',
    git: '@ai-pier/plugin-git',
    screen: '@ai-pier/plugin-screen',
    cron: '@ai-pier/plugin-cron',
    notify: '@ai-pier/plugin-notify',
    sync: '@ai-pier/plugin-sync',
    succession: '@ai-pier/plugin-succession',
    world: '@ai-pier/plugin-world',
    eval: '@ai-pier/plugin-eval',
    briefing: '@ai-pier/plugin-briefing',
    captain: '@ai-pier/plugin-captain',
    standby: '@ai-pier/plugin-standby',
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
      if (dir === 'apps/daemon/src' && file === 'bundled-plugins.ts')
        assert.deepEqual(
          lines.map((line) => line.trim()),
          ["matters: '@ai-pier/plugin-matters',"],
        );
      else assert.equal(lines.length, 0, path);
    }
  }
});

async function allocateFreePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function stopSpawnedProcess(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolveExit) => child.once('exit', () => resolveExit(true))),
    delay(5_000).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill('SIGKILL');
    await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  }
}

test('pier serve isolates broken/incompatible plugins, keeps healthy plugins functional, and exposes diagnostics while plugin add stays strict', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-serve-isolation-'));
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(homeDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 1. Bad legacy plugin: invalid v0.11 skills contract (non-string body).
  const badSkillsFile = join(root, 'bad-skills.mjs');
  await writeFile(
    badSkillsFile,
    `export default {
  protocolVersion: 1,
  id: 'legacy-bad-skills',
  name: 'Legacy Bad Skills',
  skills: [{ name: 'legacy-guide', description: 'Incompatible shape', body: 42 }],
};\n`,
  );

  // 2. Broken syntax plugin (cached as pure CLI: hasServer/hasWeb/hasNode false).
  const brokenSyntaxFile = join(root, 'broken-syntax.mjs');
  await writeFile(brokenSyntaxFile, 'export default {{{ INVALID_SYNTAX;\n');

  // 3. Server hook crash plugin: throws after partially registering an MCP tool & route.
  const crashingServerFile = join(root, 'crashing-server.mjs');
  await writeFile(
    crashingServerFile,
    `export default {
  protocolVersion: 1,
  id: 'crashing-server',
  name: 'Crashing Server',
  server(host) {
    host.registerAgentTool({
      name: 'leaked_tool',
      title: 'Leaked Tool',
      description: 'Should be rolled back when server() throws',
      access: 'read',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: () => ({ leaked: true }),
    });
    host.registerRoutes((api) => {
      api.get('/crashing-server/leaked', async () => ({ leaked: true }));
    });
    throw new Error('simulated server init crash');
  },
};\n`,
  );

  // 4. Node hook crash plugin: throws halfway through node() after registering a method.
  const crashingNodeFile = join(root, 'crashing-node.mjs');
  await writeFile(
    crashingNodeFile,
    `export default {
  protocolVersion: 1,
  id: 'crashing-node',
  name: 'Crashing Node',
  node(host) {
    host.registerMethod('halfway', () => ({ leaked: true }));
    throw new Error('simulated node init crash');
  },
};\n`,
  );

  // 5. Healthy full-stack plugin (server HTTP route + MCP tool + local node RPC).
  const healthyFile = join(root, 'healthy-demo.mjs');
  await writeFile(
    healthyFile,
    `export default {
  protocolVersion: 1,
  id: 'healthy-demo',
  name: 'Healthy Demo',
  version: '1.0.0',
  node(host) {
    host.registerMethod('echo', (params) => ({ ok: true, echoed: params ?? null }));
  },
  server(host) {
    host.registerAgentTool({
      name: 'healthy_demo_ping',
      title: 'Healthy Ping',
      description: 'Verify healthy plugin tool works alongside broken plugins',
      access: 'read',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: () => ({ status: 'pong' }),
    });
    host.registerRoutes((api) => {
      api.get('/healthy-demo/ping', async () => {
        const devices = await host.listDevices();
        const local = devices.find((d) => d.local);
        const nodeReply = await host.callDevicePlugin(local.id, 'healthy-demo', 'echo', {
          from: 'route',
        });
        return { ok: true, nodeReply };
      });
    });
  },
};\n`,
  );

  const port = await allocateFreePort();
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: stateDir,
    PIER_PORT: String(port),
    PIER_HOST: '127.0.0.1',
  };
  delete baseEnv.PIER_PLUGINS_CONFIG;
  delete baseEnv.PIER_PLUGINS;

  // Install-time strictness: `pier plugin add` MUST reject invalid skills body and syntax errors.
  await assert.rejects(
    () => addPluginEntries(stateDir, [badSkillsFile], { env: baseEnv }),
    /Invalid plugin skill bundle body/,
  );
  await assert.rejects(
    () => addPluginEntries(stateDir, [brokenSyntaxFile], { env: baseEnv }),
    /Cannot load PierPlugin/,
  );
  const cliReject = await run(process.execPath, [cli, 'plugin', 'add', badSkillsFile], {
    env: baseEnv,
  }).then(
    () => ({ exitCode: 0, stderr: '' }),
    (err: { code?: number; stderr?: string }) => ({
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stderr: String(err.stderr ?? ''),
    }),
  );
  assert.notEqual(cliReject.exitCode, 0);
  assert.match(cliReject.stderr, /Invalid plugin skill bundle body/);
  assert.equal(existsSync(join(stateDir, 'plugins.json')), false);

  // Construct plugins.json simulating pre-existing incompatible/broken plugins alongside healthy ones.
  // Intentionally omit `id` on legacy-bad-skills to verify id auto-detection & removal.
  const manifest = [
    { module: badSkillsFile, source: badSkillsFile },
    {
      id: 'broken-syntax',
      module: brokenSyntaxFile,
      source: brokenSyntaxFile,
      hasServer: false,
      hasWeb: false,
      hasNode: false,
    },
    { id: 'crashing-server', module: crashingServerFile, source: crashingServerFile },
    { id: 'crashing-node', module: crashingNodeFile, source: crashingNodeFile },
    { id: 'healthy-demo', module: healthyFile, source: healthyFile },
  ];
  await writeFile(join(stateDir, 'plugins.json'), JSON.stringify(manifest, null, 2) + '\n', {
    mode: 0o600,
  });

  // Direct unit check on loadServerPluginsIsolated & loadServerPlugins.
  const isolated = await loadServerPluginsIsolated(stateDir, baseEnv);
  assert.deepEqual(
    isolated.plugins.map((p) => p.id),
    ['crashing-server', 'crashing-node', 'healthy-demo'],
  );
  assert.equal(isolated.failures.length, 2);
  const skillsFailure = isolated.failures.find((f) => f.module === badSkillsFile);
  assert.equal(skillsFailure?.id, 'legacy-bad-skills');
  assert.equal(skillsFailure?.stage, 'load');
  assert.match(skillsFailure?.hint ?? '', /pier plugin remove legacy-bad-skills/);
  const capturedFailures: string[] = [];
  const loadedViaCompat = await loadServerPlugins(stateDir, baseEnv, {
    onFailure: (f) => capturedFailures.push(f.id ?? f.module),
  });
  assert.deepEqual(
    loadedViaCompat.map((p) => p.id),
    ['crashing-server', 'crashing-node', 'healthy-demo'],
  );
  assert.deepEqual(capturedFailures, ['legacy-bad-skills', 'broken-syntax']);

  // Launch a REAL `pier serve` daemon process and confirm single bad plugins never crash startup.
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [cli, 'serve'], {
    env: baseEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  t.after(async () => {
    await stopSpawnedProcess(child);
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `pier serve exited early (${child.exitCode}):\nSTDOUT:\n${stdoutChunks.join('')}\nSTDERR:\n${stderrChunks.join('')}`,
      );
    }
    try {
      const res = await fetch(baseUrl + '/readyz');
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      /* wait for server listen */
    }
    await delay(50);
  }
  assert.equal(ready, true, 'pier serve must become ready despite broken plugins');

  const journal = new SendJournal(stateDir);
  const masterToken = journal.token;
  journal.close();
  const api = new PierClient({ baseUrl, token: masterToken });

  // Verify healthy plugin is loaded and working end-to-end (HTTP route + MCP tool + node RPC).
  const activePlugins = await api.plugins();
  assert.deepEqual(activePlugins.map((p) => p.id).sort(), ['crashing-node', 'healthy-demo']);
  const pingRes = await api.requestJson<{
    ok: boolean;
    nodeReply: { ok: boolean; echoed: { from: string } };
  }>('/api/healthy-demo/ping');
  assert.deepEqual(pingRes, { ok: true, nodeReply: { ok: true, echoed: { from: 'route' } } });
  assert.deepEqual(await api.callPluginAgentTool('healthy_demo_ping', {}, 'read'), {
    status: 'pong',
  });

  // Verify crashing-server partial registrations were rolled back cleanly.
  await assert.rejects(() => api.callPluginAgentTool('leaked_tool', {}, 'read'), { status: 404 });
  await assert.rejects(() => api.requestJson('/api/crashing-server/leaked'), { status: 404 });

  // Verify structured Pino logs & stderr warnings include plugin id, module, error & remediation hint.
  const combinedStdout = stdoutChunks.join('');
  const combinedStderr = stderrChunks.join('');
  assert.match(combinedStdout, /"msg":"pier\.plugin\.load_failed"/);
  assert.match(combinedStdout, /"pluginId":"legacy-bad-skills"/);
  assert.match(combinedStdout, /"pluginId":"broken-syntax"/);
  assert.match(combinedStdout, /"pluginId":"crashing-server"/);
  assert.match(combinedStdout, /"msg":"pier\.node_plugin\.load_failed"/);
  assert.match(combinedStdout, /"pluginId":"crashing-node"/);
  assert.match(combinedStdout, /pier plugin remove legacy-bad-skills/);
  assert.match(combinedStderr, /\[pier\] Warning: skipping plugin "legacy-bad-skills"/);
  assert.match(combinedStderr, /\[pier\] Warning: skipping plugin "broken-syntax"/);

  // Verify admin diagnostics endpoint & auth enforcement.
  assert.equal((await fetch(baseUrl + '/api/plugins/diagnostics')).status, 401);
  const diagnostics = await api.requestJson<{
    loaded: string[];
    failures: Array<{ id?: string; module: string; stage?: string; error: string; hint?: string }>;
  }>('/api/plugins/diagnostics');
  assert.deepEqual(diagnostics.loaded.sort(), ['crashing-node', 'healthy-demo']);
  assert.equal(diagnostics.failures.length, 4);
  for (const expectedId of [
    'legacy-bad-skills',
    'broken-syntax',
    'crashing-server',
    'crashing-node',
  ]) {
    const found = diagnostics.failures.find((item) => item.id === expectedId);
    assert.ok(found, `diagnostics must report failure for ${expectedId}`);
    assert.match(found.hint ?? '', new RegExp(`pier plugin remove ${expectedId}`));
  }

  // Verify `pier doctor` exposes pluginIssues and exits non-zero.
  const doctorRun = await run(process.execPath, [cli, 'doctor'], { env: baseEnv }).then(
    (res) => ({ exitCode: 0, stdout: res.stdout, stderr: res.stderr }),
    (err: { code?: number; stdout?: string; stderr?: string }) => ({
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    }),
  );
  assert.equal(doctorRun.exitCode, 1);
  const doctorJson = JSON.parse(doctorRun.stdout) as {
    pluginIssues: Array<{ id?: string; hint?: string }>;
  };
  assert.equal(doctorJson.pluginIssues.length, 4);
  assert.ok(doctorJson.pluginIssues.some((item) => item.id === 'legacy-bad-skills'));

  // Verify `pier status` exits 0 and surfaces pluginIssues.
  const statusRun = await run(process.execPath, [cli, 'status'], { env: baseEnv });
  const statusJson = JSON.parse(statusRun.stdout) as {
    running: boolean;
    pluginIssues?: Array<{ id?: string }>;
  };
  assert.equal(statusJson.running, true);
  assert.equal(statusJson.pluginIssues?.length, 4);

  // Verify remediation command works even for legacy entries that omitted `id` in plugins.json.
  const removeOut = (
    await run(process.execPath, [cli, 'plugin', 'remove', 'legacy-bad-skills'], { env: baseEnv })
  ).stdout;
  assert.equal(JSON.parse(removeOut).id, 'legacy-bad-skills');
});

test('NodePluginRuntime isolates failing node() plugins without blocking healthy DeviceNode plugins', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-node-isolation-'));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const runtime = new NodePluginRuntime({
    deviceId: 'dev-1',
    deviceName: 'Test Device',
    stateDir,
    log(level, msg, fields) {
      logs.push({ level, msg, fields });
    },
    plugins: [
      {
        protocolVersion: 1,
        id: 'bad-node',
        name: 'Bad Node',
        node(host) {
          host.registerMethod('shouldNotLeak', () => ({ leaked: true }));
          throw new Error('broken node dependency');
        },
      },
      {
        protocolVersion: 1,
        id: 'good-node',
        name: 'Good Node',
        version: '2.0.0',
        node(host) {
          host.registerMethod('sum', (params: { a: number; b: number }) => ({
            total: params.a + params.b,
          }));
        },
      },
    ],
  });
  t.after(async () => {
    await runtime.close();
  });

  await runtime.init();
  assert.deepEqual(runtime.descriptors(), [
    { id: 'good-node', version: '2.0.0', methods: ['sum'], streams: [] },
  ]);
  assert.equal(runtime.failures().length, 1);
  assert.equal(runtime.failures()[0].id, 'bad-node');
  assert.equal(runtime.failures()[0].stage, 'node');
  assert.match(runtime.failures()[0].error, /broken node dependency/);
  assert.match(runtime.failures()[0].hint ?? '', /pier plugin remove bad-node/);
  assert.ok(
    logs.some(
      (entry) =>
        entry.level === 'warn' &&
        entry.msg === 'pier.node_plugin.load_failed' &&
        entry.fields?.pluginId === 'bad-node',
    ),
  );
  assert.deepEqual(
    await runtime.callMethod({
      pluginId: 'good-node',
      callerPluginId: 'good-node',
      method: 'sum',
      params: { a: 2, b: 3 },
    }),
    { total: 5 },
  );
  await assert.rejects(
    () =>
      runtime.callMethod({
        pluginId: 'bad-node',
        callerPluginId: 'bad-node',
        method: 'shouldNotLeak',
      }),
    { code: 'plugin_unavailable_on_device' },
  );
});

async function createSampleWebPlugin(rootDir: string, id = 'web-demo'): Promise<PierPlugin> {
  const entryFile = join(rootDir, `${id}-entry.js`);
  const cssFile = join(rootDir, `${id}-style.css`);
  await writeFile(
    entryFile,
    `export const pluginLoaded = ${JSON.stringify(id)};\nexport function marker() { return 'ok:' + pluginLoaded; }\n`,
  );
  await writeFile(cssFile, 'body[data-styled="1"] { color: rgb(12, 34, 56); }\n');
  return {
    protocolVersion: 1,
    id,
    name: 'Web Demo',
    version: '1.0.0',
    web: { entryFile, cssFile },
    server(host) {
      host.registerRoutes(
        (api) => {
          (api as { get: (path: string, handler: () => unknown) => void }).get(
            `/${id}/ping`,
            () => ({ ok: true }),
          );
        },
        { allowUserPrincipals: true },
      );
    },
  };
}

async function startSubpathProxy(
  t: TestContext,
  prefix: string,
  targetOrigin: string,
  extraHeaders?: Record<string, string>,
): Promise<string> {
  const target = new URL(targetOrigin);
  const proxy = createHttpServer((req, res) => {
    const reqUrl = req.url ?? '/';
    if (reqUrl === '/app') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head></head><body data-styled="1">host</body></html>');
      return;
    }
    if (reqUrl !== prefix && !reqUrl.startsWith(prefix + '/')) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('proxy not found');
      return;
    }
    const upstreamPath = reqUrl.slice(prefix.length) || '/';
    const upstreamReq = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        method: req.method,
        path: upstreamPath,
        headers: {
          ...req.headers,
          ...extraHeaders,
        },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on('error', (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      }
      res.end(error.message);
    });
    req.pipe(upstreamReq);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    proxy.once('error', rejectListen);
    proxy.listen(0, '127.0.0.1', () => resolveListen());
  });
  t.after(async () => {
    await new Promise<void>((resolveClose) => proxy.close(() => resolveClose()));
  });
  const address = proxy.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

test('normalizePublicBasePath and configuration validate and normalize subpath prefixes strictly', () => {
  assert.equal(normalizePublicBasePath(undefined), '');
  assert.equal(normalizePublicBasePath(''), '');
  assert.equal(normalizePublicBasePath('/'), '');
  assert.equal(normalizePublicBasePath('/pier-hub'), '/pier-hub');
  assert.equal(normalizePublicBasePath('/pier-hub/'), '/pier-hub');
  assert.equal(normalizePublicBasePath('/a/b/'), '/a/b');
  assert.equal(normalizePublicBasePath('/tenant-a/v1.0/pier_hub'), '/tenant-a/v1.0/pier_hub');

  const invalidValues = [
    'pier-hub',
    'https://host.example/pier-hub',
    '//',
    '///',
    '/pier-hub//',
    '/a//b',
    '/evil; Domain=attacker.com',
    '/evil;Path=/',
    '/a?x=1',
    '/a#frag',
    '/a\\b',
    '/a b',
    ' /pier-hub',
    '/pier-hub ',
    '/a\tb',
    '/a\nb',
    '/a\r\nSet-Cookie: a=1',
    '/a\x00b',
    '/a\x7fb',
    '/.',
    '/..',
    '/../etc',
    '/a/../b',
    '/a/./b',
    '/a/%2e%2e/b',
    '/a/%2f/b',
    '/中文',
  ];
  for (const invalid of invalidValues) {
    assert.throws(
      () => normalizePublicBasePath(invalid),
      /Invalid publicBasePath/,
      `Expected normalizePublicBasePath to reject ${JSON.stringify(invalid)}`,
    );
  }

  const defaults = configuration({});
  assert.equal(defaults.publicBasePath, '');
  assert.equal(defaults.trustForwardedPrefix, false);

  assert.equal(configuration({ PIER_PUBLIC_BASE_PATH: '/' }).publicBasePath, '');
  assert.equal(configuration({ PIER_PUBLIC_BASE_PATH: '/pier-hub/' }).publicBasePath, '/pier-hub');
  assert.equal(configuration({ PIER_PUBLIC_BASE_PATH: '/a/b/' }).publicBasePath, '/a/b');
  assert.throws(
    () => configuration({ PIER_PUBLIC_BASE_PATH: '/evil; Domain=attacker.com' }),
    /Invalid PIER_PUBLIC_BASE_PATH/,
  );

  for (const truthy of ['1', 'true', 'TRUE', ' True ', 'yes', 'YES', ' Yes ']) {
    assert.equal(
      configuration({ PIER_TRUST_FORWARDED_PREFIX: truthy }).trustForwardedPrefix,
      true,
      `Expected PIER_TRUST_FORWARDED_PREFIX=${JSON.stringify(truthy)} to be true`,
    );
  }
  for (const falsy of ['', '0', 'false', 'no', 'off', '2']) {
    assert.equal(
      configuration({ PIER_TRUST_FORWARDED_PREFIX: falsy }).trustForwardedPrefix,
      false,
      `Expected PIER_TRUST_FORWARDED_PREFIX=${JSON.stringify(falsy)} to be false`,
    );
  }
});

test('pier_assets Set-Cookie respects publicBasePath, trustForwardedPrefix, Secure flag, and rejects unsafe prefixes', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-cookie-path-'));
  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });
  const demoPlugin = await createSampleWebPlugin(workDir);

  // Fail-fast on invalid static publicBasePath in createPierHub.
  await assert.rejects(
    () =>
      createPierHub({
        stateDir: join(workDir, 'invalid-hub'),
        plugins: [demoPlugin],
        publicBasePath: '/evil; Domain=attacker.com',
      }),
    /Invalid publicBasePath/,
  );
  await assert.rejects(
    () =>
      createPierHub({
        stateDir: join(workDir, 'invalid-traversal'),
        plugins: [demoPlugin],
        publicBasePath: '/../etc',
      }),
    /Invalid publicBasePath/,
  );

  // (a) Default configuration keeps Path=/api/plugins/ and ignores forged X-Forwarded-Prefix / X-Forwarded-Proto.
  const defaultHub = await createPierHub({
    stateDir: join(workDir, 'default-hub'),
    plugins: [demoPlugin],
  });
  t.after(async () => {
    await defaultHub.close();
  });
  const defaultRes = await defaultHub.app.inject({
    method: 'GET',
    url: '/api/plugins',
    headers: { authorization: 'Bearer ' + defaultHub.masterToken },
  });
  assert.equal(defaultRes.statusCode, 200);
  assert.match(
    String(defaultRes.headers['set-cookie'] ?? ''),
    /^pier_assets=admin\.\d+\.[a-f0-9]{64}; Path=\/api\/plugins\/; Max-Age=120; HttpOnly; SameSite=Strict$/,
  );

  // (c) Default trustForwardedPrefix: false completely ignores forged X-Forwarded-Prefix and X-Forwarded-Proto.
  const forgedDefaultRes = await defaultHub.app.inject({
    method: 'GET',
    url: '/api/plugins',
    headers: {
      authorization: 'Bearer ' + defaultHub.masterToken,
      'x-forwarded-prefix': '/evil',
      'x-forwarded-proto': 'https',
    },
  });
  assert.equal(forgedDefaultRes.statusCode, 200);
  assert.match(
    String(forgedDefaultRes.headers['set-cookie'] ?? ''),
    /^pier_assets=admin\.\d+\.[a-f0-9]{64}; Path=\/api\/plugins\/; Max-Age=120; HttpOnly; SameSite=Strict$/,
  );

  // (b) Static publicBasePath '/pier-hub' and '/pier-hub/' both produce Path=/pier-hub/api/plugins/.
  for (const [label, configuredBase] of [
    ['no-trailing-slash', '/pier-hub'],
    ['with-trailing-slash', '/pier-hub/'],
  ] as const) {
    const hub = await createPierHub({
      stateDir: join(workDir, `static-${label}`),
      plugins: [demoPlugin],
      publicBasePath: configuredBase,
    });
    t.after(async () => {
      await hub.close();
    });
    const res = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins',
      headers: {
        authorization: 'Bearer ' + hub.masterToken,
        'x-forwarded-prefix': '/evil',
      },
    });
    assert.equal(res.statusCode, 200);
    assert.match(
      String(res.headers['set-cookie'] ?? ''),
      /^pier_assets=admin\.\d+\.[a-f0-9]{64}; Path=\/pier-hub\/api\/plugins\/; Max-Age=120; HttpOnly; SameSite=Strict$/,
    );
  }

  // (d) trustForwardedPrefix: true honors valid X-Forwarded-Prefix & X-Forwarded-Proto and safely falls back on malicious headers.
  const trustedHub = await createPierHub({
    stateDir: join(workDir, 'trusted-hub'),
    plugins: [demoPlugin],
    publicBasePath: '/fallback/',
    trustForwardedPrefix: true,
  });
  t.after(async () => {
    await trustedHub.close();
  });

  const validPrefixRes = await trustedHub.app.inject({
    method: 'GET',
    url: '/api/plugins',
    headers: {
      authorization: 'Bearer ' + trustedHub.masterToken,
      'x-forwarded-prefix': '/tenant-a/pier',
    },
  });
  assert.equal(validPrefixRes.statusCode, 200);
  assert.match(
    String(validPrefixRes.headers['set-cookie'] ?? ''),
    /^pier_assets=admin\.\d+\.[a-f0-9]{64}; Path=\/tenant-a\/pier\/api\/plugins\/; Max-Age=120; HttpOnly; SameSite=Strict$/,
  );

  // Comma-separated X-Forwarded-Prefix takes first entry; X-Forwarded-Proto=https, http adds ; Secure.
  const multiProxyRes = await trustedHub.app.inject({
    method: 'GET',
    url: '/api/plugins',
    headers: {
      authorization: 'Bearer ' + trustedHub.masterToken,
      'x-forwarded-prefix': '/tenant-a/pier/ , /ignored-inner',
      'x-forwarded-proto': 'https, http',
    },
  });
  assert.equal(multiProxyRes.statusCode, 200);
  assert.match(
    String(multiProxyRes.headers['set-cookie'] ?? ''),
    /^pier_assets=admin\.\d+\.[a-f0-9]{64}; Path=\/tenant-a\/pier\/api\/plugins\/; Max-Age=120; HttpOnly; SameSite=Strict; Secure$/,
  );

  // Explicit root X-Forwarded-Prefix: / normalizes to '' -> Path=/api/plugins/.
  const rootPrefixRes = await trustedHub.app.inject({
    method: 'GET',
    url: '/api/plugins',
    headers: {
      authorization: 'Bearer ' + trustedHub.masterToken,
      'x-forwarded-prefix': '/',
      'x-forwarded-proto': 'http, https',
    },
  });
  assert.equal(rootPrefixRes.statusCode, 200);
  assert.match(
    String(rootPrefixRes.headers['set-cookie'] ?? ''),
    /^pier_assets=admin\.\d+\.[a-f0-9]{64}; Path=\/api\/plugins\/; Max-Age=120; HttpOnly; SameSite=Strict$/,
  );

  // Malicious X-Forwarded-Prefix values never inject Cookie attributes or cause 500; they fall back to static '/fallback'.
  for (const malicious of [
    '/evil; Domain=attacker.com',
    '/../etc',
    '/a/../b',
    '/a//b',
    '/a?x=1',
    '/a#frag',
    '/a\\b',
    'no-leading-slash',
    '/a/%2e%2e/secret',
  ]) {
    const res = await trustedHub.app.inject({
      method: 'GET',
      url: '/api/plugins',
      headers: {
        authorization: 'Bearer ' + trustedHub.masterToken,
        'x-forwarded-prefix': malicious,
      },
    });
    assert.equal(res.statusCode, 200, `Malicious prefix ${malicious} must not crash with 500`);
    const cookie = String(res.headers['set-cookie'] ?? '');
    assert.match(
      cookie,
      /^pier_assets=admin\.\d+\.[a-f0-9]{64}; Path=\/fallback\/api\/plugins\/; Max-Age=120; HttpOnly; SameSite=Strict$/,
      `Malicious prefix ${malicious} must fall back to static publicBasePath`,
    );
    assert.equal(cookie.includes('Domain='), false);
  }
});

test('real subpath reverse proxy + Chromium browser end-to-end loads plugin JS/CSS via pier_assets cookie (multi-tenant & pier serve)', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-subpath-e2e-'));
  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });
  const demoPlugin = await createSampleWebPlugin(workDir, 'subpath-demo');
  const userPolicy = {
    resolvePrincipal(req: { headers: Record<string, string | string[] | undefined> }) {
      if (req.headers['x-host-user'] === 'alice-session') {
        return { id: 'alice', role: 'user' as const };
      }
      return undefined;
    },
  };

  // 1. Control group: Hub WITHOUT publicBasePath behind /pier-hub proxy fails browser asset fetch with 401.
  const unconfiguredHub = await createPierHub({
    stateDir: join(workDir, 'hub-no-base'),
    plugins: [demoPlugin],
    policy: userPolicy,
  });
  t.after(async () => {
    await unconfiguredHub.close();
  });
  const unconfiguredOrigin = await unconfiguredHub.listen();
  const unconfiguredProxy = await startSubpathProxy(t, '/pier-hub', unconfiguredOrigin);

  // 2. Fixed group: Hub WITH publicBasePath '/pier-hub/' behind /pier-hub proxy succeeds end-to-end in Chromium.
  const configuredHub = await createPierHub({
    stateDir: join(workDir, 'hub-with-base'),
    plugins: [demoPlugin],
    policy: userPolicy,
    publicBasePath: '/pier-hub/',
  });
  t.after(async () => {
    await configuredHub.close();
  });
  const configuredOrigin = await configuredHub.listen();
  const configuredProxy = await startSubpathProxy(t, '/pier-hub', configuredOrigin);

  // 3. Real `pier serve` process configured via PIER_PUBLIC_BASE_PATH + PIER_TRUST_FORWARDED_PREFIX.
  const cliStateDir = join(workDir, 'serve-state');
  const cliHomeDir = join(workDir, 'serve-home');
  await mkdir(cliStateDir, { recursive: true, mode: 0o700 });
  await mkdir(cliHomeDir, { recursive: true });
  const cliPluginFile = join(workDir, 'serve-web-plugin.mjs');
  await writeFile(
    cliPluginFile,
    `export default {
  protocolVersion: 1,
  id: 'serve-web',
  name: 'Serve Web',
  version: '1.0.0',
  web: {
    entryFile: ${JSON.stringify(demoPlugin.web!.entryFile)},
    cssFile: ${JSON.stringify(demoPlugin.web!.cssFile)},
  },
};\n`,
  );
  await writeFile(
    join(cliStateDir, 'plugins.json'),
    JSON.stringify([{ id: 'serve-web', module: cliPluginFile, source: cliPluginFile }], null, 2) +
      '\n',
    { mode: 0o600 },
  );

  // Verify invalid PIER_PUBLIC_BASE_PATH fails fast on `pier serve` startup.
  const badServe = await run(process.execPath, [cli, 'serve'], {
    env: {
      ...process.env,
      HOME: cliHomeDir,
      USERPROFILE: cliHomeDir,
      PIER_STATE_DIR: cliStateDir,
      PIER_PUBLIC_BASE_PATH: '/bad; Domain=attacker.com',
    },
  }).then(
    () => ({ exitCode: 0, stderr: '' }),
    (err: { code?: number; stderr?: string }) => ({
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stderr: String(err.stderr ?? ''),
    }),
  );
  assert.notEqual(badServe.exitCode, 0);
  assert.match(badServe.stderr, /Invalid PIER_PUBLIC_BASE_PATH/);

  const servePort = await allocateFreePort();
  const serveEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: cliHomeDir,
    USERPROFILE: cliHomeDir,
    PIER_STATE_DIR: cliStateDir,
    PIER_PORT: String(servePort),
    PIER_HOST: '127.0.0.1',
    PIER_PUBLIC_BASE_PATH: '/pier-hub/',
    PIER_TRUST_FORWARDED_PREFIX: 'true',
  };
  delete serveEnv.PIER_PLUGINS_CONFIG;
  delete serveEnv.PIER_PLUGINS;

  const serveChild = spawn(process.execPath, [cli, 'serve'], {
    env: serveEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serveStderr: string[] = [];
  serveChild.stderr?.on('data', (chunk: Buffer) => serveStderr.push(chunk.toString('utf8')));
  t.after(async () => {
    await stopSpawnedProcess(serveChild);
  });

  const serveOrigin = `http://127.0.0.1:${servePort}`;
  let serveReady = false;
  const readyDeadline = Date.now() + 20_000;
  while (Date.now() < readyDeadline) {
    if (serveChild.exitCode !== null) {
      throw new Error(`pier serve exited early (${serveChild.exitCode}):\n${serveStderr.join('')}`);
    }
    try {
      const res = await fetch(serveOrigin + '/readyz');
      if (res.ok) {
        serveReady = true;
        break;
      }
    } catch {
      /* waiting */
    }
    await delay(50);
  }
  assert.equal(serveReady, true);

  const serveJournal = new SendJournal(cliStateDir);
  const serveMasterToken = serveJournal.token;
  serveJournal.close();

  // Verify X-Forwarded-Prefix + X-Forwarded-Proto & malicious fallback directly against live `pier serve`.
  const forwardedRes = await fetch(serveOrigin + '/api/plugins', {
    headers: {
      authorization: 'Bearer ' + serveMasterToken,
      'x-forwarded-prefix': '/tenant-live/pier/',
      'x-forwarded-proto': 'https',
    },
  });
  assert.equal(forwardedRes.status, 200);
  assert.match(
    forwardedRes.headers.get('set-cookie') ?? '',
    /^pier_assets=admin\.\d+\.[a-f0-9]{64}; Path=\/tenant-live\/pier\/api\/plugins\/; Max-Age=120; HttpOnly; SameSite=Strict; Secure$/,
  );
  const maliciousLiveRes = await fetch(serveOrigin + '/api/plugins', {
    headers: {
      authorization: 'Bearer ' + serveMasterToken,
      'x-forwarded-prefix': '/evil; Domain=attacker.com',
    },
  });
  assert.equal(maliciousLiveRes.status, 200);
  assert.match(
    maliciousLiveRes.headers.get('set-cookie') ?? '',
    /^pier_assets=admin\.\d+\.[a-f0-9]{64}; Path=\/pier-hub\/api\/plugins\/; Max-Age=120; HttpOnly; SameSite=Strict$/,
  );

  const serveProxy = await startSubpathProxy(t, '/pier-hub', serveOrigin);

  // Real Chromium browser verification across all three subpath proxies.
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
  });

  // Control: browser does NOT send Path=/api/plugins/ cookie to /pier-hub/api/plugins/:id/web/entry.js -> 401.
  {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(unconfiguredProxy + '/app');
      const result = await page.evaluate(async () => {
        const listRes = await fetch('/pier-hub/api/plugins', {
          headers: { 'x-host-user': 'alice-session' },
        });
        const assetRes = await fetch('/pier-hub/api/plugins/subpath-demo/web/entry.js');
        return { listStatus: listRes.status, assetStatus: assetRes.status };
      });
      assert.equal(result.listStatus, 200);
      assert.equal(result.assetStatus, 401);
    } finally {
      await context.close();
    }
  }

  // Fixed multi-tenant Hub: browser automatically sends pier_assets=user... cookie to /pier-hub/api/plugins/:id/web/{entry.js,style.css} -> 200.
  {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const assetStatuses = new Map<string, number>();
      page.on('response', (response) => {
        const path = new URL(response.url()).pathname;
        if (path.startsWith('/pier-hub/api/plugins/subpath-demo/web/')) {
          assetStatuses.set(path, response.status());
        }
      });
      await page.goto(configuredProxy + '/app');
      const result = await page.evaluate(async () => {
        const listRes = await fetch('/pier-hub/api/plugins', {
          headers: { 'x-host-user': 'alice-session' },
        });
        const list = (await listRes.json()) as Array<{
          id: string;
          web?: { entryUrl: string; cssUrl?: string };
        }>;
        const entry = list[0]?.web?.entryUrl;
        const css = list[0]?.web?.cssUrl;
        const mod = (await import(/* @vite-ignore */ '/pier-hub' + entry)) as {
          marker: () => string;
        };
        const cssLoaded = await new Promise<boolean>((resolveCss) => {
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = '/pier-hub' + css;
          link.onload = () => resolveCss(true);
          link.onerror = () => resolveCss(false);
          document.head.append(link);
        });
        return {
          listStatus: listRes.status,
          marker: mod.marker(),
          cssLoaded,
          bodyColor: getComputedStyle(document.body).color,
        };
      });
      assert.equal(result.listStatus, 200);
      assert.equal(result.marker, 'ok:subpath-demo');
      assert.equal(result.cssLoaded, true);
      assert.equal(result.bodyColor, 'rgb(12, 34, 56)');
      assert.equal(assetStatuses.get('/pier-hub/api/plugins/subpath-demo/web/entry.js'), 200);
      assert.equal(assetStatuses.get('/pier-hub/api/plugins/subpath-demo/web/style.css'), 200);
      const cookies = await context.cookies(configuredProxy + '/pier-hub/api/plugins/');
      const assetCookie = cookies.find((c) => c.name === 'pier_assets');
      assert.ok(assetCookie);
      assert.equal(assetCookie.path, '/pier-hub/api/plugins/');
      assert.equal(assetCookie.httpOnly, true);
      assert.equal(assetCookie.sameSite, 'Strict');
      assert.match(assetCookie.value, /^user\.\d+\.[a-f0-9]{64}$/);
    } finally {
      await context.close();
    }
  }

  // Real `pier serve` behind /pier-hub subpath proxy: Chromium loads entry.js with cookie -> 200.
  {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(serveProxy + '/app');
      const result = await page.evaluate(async (token: string) => {
        const listRes = await fetch('/pier-hub/api/plugins', {
          headers: { authorization: 'Bearer ' + token },
        });
        const assetRes = await fetch('/pier-hub/api/plugins/serve-web/web/entry.js');
        return {
          listStatus: listRes.status,
          assetStatus: assetRes.status,
          body: await assetRes.text(),
        };
      }, serveMasterToken);
      assert.equal(result.listStatus, 200);
      assert.equal(result.assetStatus, 200);
      assert.match(result.body, /export function marker/);
    } finally {
      await context.close();
    }
  }
});

test('PierPlugin v1 scope: hub-only is hard-skipped by NodePluginRuntime while loading normally on Hub', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-hub-only-scope-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  let hubOnlyNodeCalled = false;
  let hubOnlyServerCalled = false;
  let anyNodeCalled = false;

  const hubOnlyPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'hub-only-notifier',
    name: 'Hub Only Notifier',
    version: '1.2.0',
    scope: 'hub-only',
    server(host) {
      hubOnlyServerCalled = true;
      host.registerRoutes((api) => {
        (api as { get: (path: string, handler: () => Promise<object>) => void }).get(
          '/hub-only-notifier/ping',
          async () => ({
            ok: true,
            scope: 'hub-only',
          }),
        );
      });
    },
    node(host) {
      hubOnlyNodeCalled = true;
      host.registerMethod('shouldNeverRun', () => ({ leaked: true }));
    },
  };

  const anyScopePlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'anywhere-worker',
    name: 'Anywhere Worker',
    version: '1.0.0',
    scope: 'any',
    node(host) {
      anyNodeCalled = true;
      host.registerMethod('ping', () => ({ pong: true }));
    },
  };

  // 1. NodePluginRuntime hard-skips scope: 'hub-only' before calling node(), logs & records hub_only_skipped.
  const nodeLogs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const nodeRuntime = new NodePluginRuntime({
    deviceId: 'node-dev-1',
    deviceName: 'Collector Node',
    stateDir,
    plugins: [hubOnlyPlugin, anyScopePlugin],
    log(level, msg, fields) {
      nodeLogs.push({ level, msg, fields });
    },
  });
  t.after(() => nodeRuntime.close());

  await nodeRuntime.init();
  assert.equal(hubOnlyNodeCalled, false, 'hub-only plugin node() must never execute');
  assert.equal(anyNodeCalled, true, 'scope: any plugin node() must execute normally');
  assert.deepEqual(nodeRuntime.descriptors(), [
    { id: 'anywhere-worker', version: '1.0.0', methods: ['ping'], streams: [] },
  ]);
  assert.deepEqual(nodeRuntime.failures(), []);
  assert.deepEqual(nodeRuntime.skipped(), [
    {
      id: 'hub-only-notifier',
      module: '<inline>',
      scope: 'hub-only',
      reason: 'hub_only_skipped',
      stage: 'node',
    },
  ]);
  assert.ok(
    nodeLogs.some(
      (entry) =>
        entry.level === 'info' &&
        entry.msg === 'pier.node_plugin.hub_only_skipped' &&
        entry.fields?.pluginId === 'hub-only-notifier' &&
        entry.fields?.reason === 'hub_only_skipped',
    ),
  );
  await assert.rejects(
    () =>
      nodeRuntime.callMethod({
        pluginId: 'hub-only-notifier',
        callerPluginId: 'hub-only-notifier',
        method: 'shouldNeverRun',
      }),
    { code: 'plugin_unavailable_on_device' },
  );

  // 2. Hub server loads scope: 'hub-only' normally, exposes scope in summaries and skipped diagnostics.
  const journal = new SendJournal(stateDir);
  const service = new PierService([], () => true);
  const app = buildServer({
    service,
    journal,
    plugins: [hubOnlyPlugin, anyScopePlugin],
  });
  t.after(() => app.close());

  const pingRes = await app.inject({
    method: 'GET',
    url: '/api/hub-only-notifier/ping',
    headers: { authorization: 'Bearer ' + journal.token },
  });
  assert.equal(pingRes.statusCode, 200);
  assert.deepEqual(pingRes.json(), { ok: true, scope: 'hub-only' });
  assert.equal(hubOnlyServerCalled, true);
  assert.equal(hubOnlyNodeCalled, false, 'localNodeRuntime on Hub must also honor hub-only');

  const pluginsRes = await app.inject({
    method: 'GET',
    url: '/api/plugins',
    headers: { authorization: 'Bearer ' + journal.token },
  });
  assert.equal(pluginsRes.statusCode, 200);
  const summaries = pluginsRes.json() as Array<{ id: string; scope?: string }>;
  assert.equal(summaries.find((p) => p.id === 'hub-only-notifier')?.scope, 'hub-only');
  assert.equal(summaries.find((p) => p.id === 'anywhere-worker')?.scope, 'any');

  const diagRes = await app.inject({
    method: 'GET',
    url: '/api/plugins/diagnostics',
    headers: { authorization: 'Bearer ' + journal.token },
  });
  assert.equal(diagRes.statusCode, 200);
  const diag = diagRes.json() as {
    loaded: string[];
    failures: unknown[];
    skipped: Array<{ id: string; scope: string; reason: string; stage: string }>;
  };
  assert.ok(diag.loaded.includes('hub-only-notifier'));
  assert.deepEqual(diag.failures, []);
  assert.deepEqual(diag.skipped, [
    {
      id: 'hub-only-notifier',
      module: '<inline>',
      scope: 'hub-only',
      reason: 'hub_only_skipped',
      stage: 'node',
    },
  ]);

  // 3. Manifest persistence and validation preserve scope and reject invalid values.
  const modDir = await mkdtemp(join(tmpdir(), 'pier-hub-only-mod-'));
  t.after(() => rm(modDir, { recursive: true, force: true }));
  const validMod = join(modDir, 'valid-hub-only.mjs');
  await writeFile(
    validMod,
    `export default { protocolVersion: 1, id: 'manifest-hub-only', name: 'Manifest Hub Only', scope: 'hub-only', server() {} };\n`,
  );
  const added = await addPluginEntries(stateDir, [validMod]);
  assert.equal(added.added[0].id, 'manifest-hub-only');
  const savedManifest = JSON.parse(await readFile(added.file, 'utf8')) as Array<{
    id?: string;
    scope?: string;
  }>;
  assert.equal(savedManifest.find((e) => e.id === 'manifest-hub-only')?.scope, 'hub-only');

  const invalidMod = join(modDir, 'invalid-scope.mjs');
  await writeFile(
    invalidMod,
    `export default { protocolVersion: 1, id: 'bad-scope', name: 'Bad Scope', scope: 'node-only' };\n`,
  );
  await assert.rejects(() => addPluginEntries(stateDir, [invalidMod]), /Invalid PierPlugin v1/);
});
