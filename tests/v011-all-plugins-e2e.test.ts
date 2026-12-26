import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createCronPlugin } from '../plugins/cron/src/index.ts';
import { createFilesPlugin } from '../plugins/files/src/index.ts';
import { createGitPlugin } from '../plugins/git/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createPreviewPlugin } from '../plugins/preview/src/index.ts';
import { createScreenPlugin } from '../plugins/screen/src/index.ts';
import { createTerminalPlugin } from '../plugins/terminal/src/index.ts';
import { createUsagePlugin } from '../plugins/usage/src/index.ts';
import { openMobileCompose, openMobileSessionList } from './helpers/mobile-nav.ts';

const execFileAsync = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const WsClient = daemonRequire('ws') as new (
  address: string,
  options?: { headers?: Record<string, string> },
) => {
  once(event: string, listener: (...args: unknown[]) => void): void;
  close(): void;
  terminate(): void;
};

const ALL_OFFICIAL_PLUGIN_SPECS = [
  {
    id: 'matters',
    cliCommand: 'matter',
    module: resolve('plugins/matters/src/index.ts'),
    hasNode: false,
  },
  {
    id: 'terminal',
    cliCommand: 'terminal',
    module: resolve('plugins/terminal/src/index.ts'),
    hasNode: true,
    options: { shell: '/bin/sh' },
  },
  {
    id: 'preview',
    cliCommand: 'preview',
    module: resolve('plugins/preview/src/index.ts'),
    hasNode: true,
  },
  {
    id: 'usage',
    cliCommand: 'usage',
    module: resolve('plugins/usage/src/index.ts'),
    hasNode: true,
  },
  {
    id: 'files',
    cliCommand: 'files',
    module: resolve('plugins/files/src/index.ts'),
    hasNode: true,
  },
  {
    id: 'git',
    cliCommand: 'git',
    module: resolve('plugins/git/src/index.ts'),
    hasNode: true,
  },
  {
    id: 'screen',
    cliCommand: 'screen',
    module: resolve('plugins/screen/src/index.ts'),
    hasNode: true,
  },
  {
    id: 'cron',
    cliCommand: 'cron',
    module: resolve('plugins/cron/src/index.ts'),
    hasNode: false,
  },
] as const;

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    await delay(100);
  }
  const detail = lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${detail}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

async function initGitRepo(repoDir: string, files: Record<string, string>, dirtyFile?: string) {
  await mkdir(repoDir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(repoDir, relPath);
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Pier Integration Test'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'pier-test@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'chore: seed integration workspace'], {
    cwd: repoDir,
  });
  if (dirtyFile) {
    const abs = join(repoDir, dirtyFile);
    await writeFile(abs, files[dirtyFile] + '\n// v0.11 integration diff line\n', 'utf8');
  }
}

async function writeFixtureRuntime(
  dir: string,
  opts: { id: string; label: string; nativeId: string; title: string; cwd: string },
): Promise<string> {
  const runtimeFile = join(dir, `runtime-${opts.id}.mjs`);
  const configFile = join(dir, `runtimes-${opts.id}.json`);
  const updatedAt = new Date().toISOString();
  await writeFile(
    runtimeFile,
    `
    export default {
      protocolVersion: 1,
      id: ${JSON.stringify(opts.id)},
      label: ${JSON.stringify(opts.label)},
      create({ options }) {
        const session = {
          nativeId: ${JSON.stringify(opts.nativeId)},
          title: ${JSON.stringify(opts.title)},
          cwd: options.cwd,
          updatedAt: ${JSON.stringify(updatedAt)},
        };
        return {
          source: options.cwd,
          adapter: {
            agent: ${JSON.stringify(opts.id)},
            async list() {
              return [session];
            },
            async lookup(id) {
              if (id !== session.nativeId) {
                const err = new Error('Session not found: ' + id);
                err.status = 404;
                throw err;
              }
              return session;
            },
            async read(id) {
              if (id !== session.nativeId) {
                const err = new Error('Session not found: ' + id);
                err.status = 404;
                throw err;
              }
              return {
                session,
                access: { mode: 'reply' },
                messages: [
                  { id: 'm1', turnId: 't1', role: 'user', text: 'Verify all 8 official plugins together.' },
                  { id: 'm2', turnId: 't1', role: 'assistant', text: 'All 8 plugins are active in this workspace.' },
                ],
              };
            },
            async send(id) {
              return { nativeId: id };
            },
          },
        };
      },
    };
    `,
    'utf8',
  );
  await writeFile(
    configFile,
    JSON.stringify([{ module: runtimeFile, options: { cwd: opts.cwd } }], null, 2),
    'utf8',
  );
  return configFile;
}

interface SpawnedPierServer {
  child: ChildProcess;
  baseUrl: string;
  token: string;
  env: NodeJS.ProcessEnv;
  stderr: () => string;
  stopGracefully(): Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    elapsedMs: number;
  }>;
}

async function spawnPierServe(
  t: TestContext,
  options: {
    stateDir: string;
    homeDir: string;
    port: number;
    runtimeConfig: string;
    projectDir: string;
  },
): Promise<SpawnedPierServer> {
  const claudeHome = join(options.homeDir, 'claude');
  const codexHome = join(options.homeDir, 'codex');
  await Promise.all([
    mkdir(options.stateDir, { recursive: true, mode: 0o700 }),
    mkdir(claudeHome, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
  ]);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: options.homeDir,
    PIER_STATE_DIR: options.stateDir,
    PIER_PORT: String(options.port),
    PIER_HOST: '127.0.0.1',
    PIER_RUNTIME_CONFIG: options.runtimeConfig,
    PIER_PROJECTS: JSON.stringify([options.projectDir]),
    PIER_CLAUDE_HOME: claudeHome,
    CODEX_HOME: codexHome,
    PIER_CODEX_ENDPOINT: 'unix://' + join(options.stateDir, 'inactive-codex.sock'),
    PIER_LOG_LEVEL: 'warn',
  };
  delete env.PIER_PLUGINS;
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PUBLIC_CERT;

  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [cliEntry, 'serve'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;

  let stopped = false;
  const stopGracefully = async () => {
    if (stopped) {
      const [code, signal] = await exited;
      return { code, signal, elapsedMs: 0 };
    }
    stopped = true;
    const start = Date.now();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    const result = await Promise.race([
      exited.then(([code, signal]) => ({ code, signal, timedOut: false })),
      delay(10_000).then(() => ({ code: null, signal: null, timedOut: true })),
    ]);
    if (result.timedOut && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
      throw new Error(
        `pier serve on port ${options.port} failed to exit gracefully within 10s (likely leaked timer/handle). stderr:\n${stderrChunks.join('').slice(-2000)}`,
      );
    }
    return { code: result.code, signal: result.signal, elapsedMs: Date.now() - start };
  };

  t.after(async () => {
    if (!stopped && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(5_000)]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
  });

  const baseUrl = `http://127.0.0.1:${options.port}`;
  await waitFor(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(
          `pier serve exited early (${child.exitCode}): ${stderrChunks.join('').slice(-2000)}`,
        );
      }
      try {
        const res = await fetch(baseUrl + '/readyz');
        return res.ok;
      } catch {
        return false;
      }
    },
    `pier serve ready on ${baseUrl}`,
    25_000,
  );

  const journal = new SendJournal(options.stateDir);
  const token = journal.token;
  journal.close();

  return {
    child,
    baseUrl,
    token,
    env,
    stderr: () => stderrChunks.join(''),
    stopGracefully,
  };
}

function connectWsExpectRejected(url: string): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    const ws = new WsClient(url);
    ws.once('open', () => {
      ws.close();
      reject(new Error(`Expected unauthenticated WS upgrade rejection for ${url}, got 101`));
    });
    ws.once('unexpected-response', (_req, rawRes) => {
      const res = rawRes as { statusCode?: number; resume(): void };
      res.resume();
      ws.terminate();
      resolveStatus(res.statusCode ?? 0);
    });
    ws.once('error', () => {
      /* unexpected-response handles rejection */
    });
  });
}

async function discoverMcpTools(
  access: 'read' | 'read-write',
  env: NodeJS.ProcessEnv,
  toolsMode?: 'compact' | 'full',
) {
  const mcp = new Client({ name: 'v011-all-plugins-e2e', version: '1.0.0' });
  await mcp.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, 'mcp', '--access', access, ...(toolsMode ? ['--tools', toolsMode] : [])],
      env: Object.fromEntries(
        Object.entries(env).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      ),
      stderr: 'pipe',
    }),
  );
  try {
    return (await mcp.listTools()).tools;
  } finally {
    await mcp.close();
  }
}

test(
  'v0.11 all 8 official plugins coexist in real pier serve Hub + paired remote DeviceNode, pass 4-quadrant Playwright E2E, and shut down with zero leaks',
  { timeout: 180_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-v011-all-plugins-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const hubStateDir = join(workDir, 'hub-state');
    const hubHomeDir = join(workDir, 'hub-home');
    const hubRepoDir = join(workDir, 'hub-repo');
    const nodeStateDir = join(workDir, 'node-state');
    const nodeHomeDir = join(workDir, 'node-home');
    const nodeRepoDir = join(workDir, 'node-repo');

    await Promise.all([
      mkdir(hubStateDir, { recursive: true, mode: 0o700 }),
      mkdir(nodeStateDir, { recursive: true, mode: 0o700 }),
      initGitRepo(
        hubRepoDir,
        {
          'README.md': '# AI Pier v0.11 Hub Workspace\n\nAll 8 plugins active.\n',
          'src/app.ts': 'export const version = "0.11.0";\n',
        },
        'src/app.ts',
      ),
      initGitRepo(
        nodeRepoDir,
        {
          'README.md': '# AI Pier v0.11 Remote DeviceNode Workspace\n',
          'src/remote.ts': 'export const device = "remote-node";\n',
        },
        'src/remote.ts',
      ),
    ]);

    const pluginsManifest = ALL_OFFICIAL_PLUGIN_SPECS.map((spec) => ({
      id: spec.id,
      module: spec.module,
      ...('options' in spec ? { options: spec.options } : {}),
    }));
    await Promise.all([
      writeFile(join(hubStateDir, 'plugins.json'), JSON.stringify(pluginsManifest, null, 2)),
      writeFile(join(nodeStateDir, 'plugins.json'), JSON.stringify(pluginsManifest, null, 2)),
    ]);

    const [hubRuntimeConfig, nodeRuntimeConfig] = await Promise.all([
      writeFixtureRuntime(workDir, {
        id: 'codex',
        label: 'Codex Fixture',
        nativeId: 'hub-v011-ses-1',
        title: 'v0.11 Local Integration Session',
        cwd: hubRepoDir,
      }),
      writeFixtureRuntime(workDir, {
        id: 'claude',
        label: 'Claude Fixture',
        nativeId: 'remote-v011-ses-1',
        title: 'v0.11 Remote Integration Session',
        cwd: nodeRepoDir,
      }),
    ]);

    const [hubPort, nodePort] = await Promise.all([freePort(), freePort()]);
    const hubProc = await spawnPierServe(t, {
      stateDir: hubStateDir,
      homeDir: hubHomeDir,
      port: hubPort,
      runtimeConfig: hubRuntimeConfig,
      projectDir: hubRepoDir,
    });
    const nodeProc = await spawnPierServe(t, {
      stateDir: nodeStateDir,
      homeDir: nodeHomeDir,
      port: nodePort,
      runtimeConfig: nodeRuntimeConfig,
      projectDir: nodeRepoDir,
    });

    const hubApi = new PierClient({ baseUrl: hubProc.baseUrl, token: hubProc.token });
    const nodeApi = new PierClient({ baseUrl: nodeProc.baseUrl, token: nodeProc.token });

    // 1. Pair the real remote DeviceNode into the real Hub and wait for federated online status.
    const pairCode = await hubApi.createDevicePairCode({ origin: hubProc.baseUrl });
    await nodeApi.pairDeviceWithCode({
      origin: hubProc.baseUrl,
      code: pairCode.code,
      name: 'v011-remote-devbox',
    });
    const remoteDeviceId = (await nodeApi.devices()).id;
    await waitFor(
      async () => {
        const ws = await hubApi.devices();
        return ws.devices.some((d) => d.id === remoteDeviceId && d.online);
      },
      'paired remote DeviceNode online on Hub',
      20_000,
    );

    // Wait until both local Hub session and federated remote DeviceNode session are visible on Hub.
    let localSessionId = '';
    let remoteSessionId = '';
    await waitFor(
      async () => {
        const list = await hubApi.list();
        const local = list.sessions.find((s) => s.title === 'v0.11 Local Integration Session');
        const remote = list.sessions.find((s) => s.title === 'v0.11 Remote Integration Session');
        if (local && remote) {
          localSessionId = local.id;
          remoteSessionId = remote.id;
          return true;
        }
        return false;
      },
      'both local and remote fixture sessions discovered on Hub',
      15_000,
    );

    // 2. Verify all 8 plugins registered cleanly on Hub (zero conflicts) and their web assets serve 200.
    const registeredPlugins = await hubApi.plugins();
    const expectedIds = ALL_OFFICIAL_PLUGIN_SPECS.map((spec) => spec.id).sort();
    assert.deepEqual(
      registeredPlugins.map((p) => p.id).sort(),
      expectedIds,
      'Hub must expose all 8 official plugins without conflict',
    );
    for (const plugin of registeredPlugins) {
      assert.equal(plugin.capabilities.routes, true, `${plugin.id} must register HTTP routes`);
      assert.equal(plugin.capabilities.cli, true, `${plugin.id} must register CLI commands`);
      assert.equal(plugin.capabilities.web, true, `${plugin.id} must register Web assets`);
      assert.equal(plugin.capabilities.skill, true, `${plugin.id} must expose Skill docs`);
      assert.ok(plugin.web?.entryUrl, `${plugin.id} missing web.entryUrl`);
      const entryRes = await fetch(hubProc.baseUrl + plugin.web.entryUrl, {
        headers: { authorization: 'Bearer ' + hubProc.token },
      });
      assert.equal(entryRes.status, 200, `${plugin.id} entryUrl must return 200`);
      await entryRes.arrayBuffer();
      if (plugin.web.cssUrl) {
        const cssRes = await fetch(hubProc.baseUrl + plugin.web.cssUrl, {
          headers: { authorization: 'Bearer ' + hubProc.token },
        });
        assert.equal(cssRes.status, 200, `${plugin.id} cssUrl must return 200`);
        await cssRes.arrayBuffer();
      }
    }

    // 3. Seed one Matter + one Cron job so sidebar and workspace views render real live entities,
    //    and verify all 8 plugin HTTP route families return 200 across both local Hub & remote DeviceNode.
    const seededMatter = await hubApi.requestJson<{ id: string; title: string }>('/api/matters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'v0.11 Integration Matter',
        summary: 'Verify all 8 official plugins side by side',
      }),
    });
    assert.equal(seededMatter.title, 'v0.11 Integration Matter');
    await hubApi.requestJson(`/api/matters/${seededMatter.id}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: localSessionId, role: 'coordinator' }),
    });
    await hubApi.requestJson(`/api/matters/${seededMatter.id}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: remoteSessionId, role: 'member' }),
    });

    const seededCron = await hubApi.requestJson<{ job: { id: string; name: string } }>(
      '/api/plugins/cron/jobs',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'v0.11 Nightly Check',
          kind: 'cron',
          cron: '0 3 * * *',
          timezone: 'UTC',
          enabled: false,
          targetMode: 'existing-session',
          sessionId: localSessionId,
          prompt: 'Run nightly integration summary',
        }),
      },
    );
    assert.equal(seededCron.job.name, 'v0.11 Nightly Check');

    const apiProbes = [
      '/api/matters/workspace',
      '/api/plugins/terminal/devices',
      '/api/plugins/terminal/shells',
      '/api/plugins/preview/devices',
      '/api/plugins/preview/targets',
      '/api/plugins/usage/summary',
      '/api/plugins/usage/devices',
      `/api/plugins/files/tree?sessionId=${encodeURIComponent(localSessionId)}`,
      `/api/plugins/files/tree?sessionId=${encodeURIComponent(remoteSessionId)}`,
      `/api/plugins/git/status?sessionId=${encodeURIComponent(localSessionId)}`,
      `/api/plugins/git/status?sessionId=${encodeURIComponent(remoteSessionId)}`,
      '/api/plugins/screen/status',
      `/api/plugins/screen/targets?sessionId=${encodeURIComponent(localSessionId)}`,
      '/api/plugins/cron/jobs',
    ];
    for (const path of apiProbes) {
      const res = await fetch(hubProc.baseUrl + path, {
        headers: { authorization: 'Bearer ' + hubProc.token },
      });
      assert.equal(res.status, 200, `Expected HTTP 200 for ${path}, got ${res.status}`);
      await res.json();
    }

    // Verify cross-device federated visibility for all node()-enabled plugins.
    const terminalDevices = await hubApi.requestJson<{
      devices: Array<{ id: string; online: boolean; hasTerminalPlugin: boolean }>;
    }>('/api/plugins/terminal/devices');
    assert.ok(
      terminalDevices.devices.some(
        (d) => d.id === remoteDeviceId && d.online && d.hasTerminalPlugin,
      ),
      'remote DeviceNode must advertise terminal node() plugin',
    );
    const previewDevices = await hubApi.requestJson<{
      devices: Array<{ id: string; online: boolean; previewSupported: boolean }>;
    }>('/api/plugins/preview/devices');
    assert.ok(
      previewDevices.devices.some((d) => d.id === remoteDeviceId && d.online && d.previewSupported),
      'remote DeviceNode must advertise preview node() plugin',
    );
    const usageDevices = await hubApi.requestJson<{
      devices: Array<{ deviceId: string; online: boolean; hasUsagePlugin: boolean }>;
    }>('/api/plugins/usage/devices');
    assert.ok(
      usageDevices.devices.some(
        (d) => d.deviceId === remoteDeviceId && d.online && d.hasUsagePlugin,
      ),
      'remote DeviceNode must advertise usage node() plugin',
    );
    const screenStatus = await hubApi.requestJson<{
      devices: Array<{ deviceId: string; online: boolean; pluginAvailable: boolean }>;
    }>('/api/plugins/screen/status');
    assert.ok(
      screenStatus.devices.some(
        (d) => d.deviceId === remoteDeviceId && d.online && d.pluginAvailable,
      ),
      'remote DeviceNode must advertise screen node() plugin',
    );
    const remoteGitStatus = await hubApi.requestJson<{
      isGitRepo: boolean;
      unstaged: Array<{ path: string }>;
    }>(`/api/plugins/git/status?sessionId=${encodeURIComponent(remoteSessionId)}`);
    assert.equal(remoteGitStatus.isGitRepo, true);
    assert.ok(remoteGitStatus.unstaged.some((f) => f.path === 'src/remote.ts'));
    const remoteFilesTree = await hubApi.requestJson<{
      entries: Array<{ name: string }>;
    }>(`/api/plugins/files/tree?sessionId=${encodeURIComponent(remoteSessionId)}`);
    assert.ok(remoteFilesTree.entries.some((e) => e.name === 'README.md'));

    // 4. Verify all 3 plugin WebSocket routes are mounted without collision (rejecting unauthenticated upgrade with 401/403, never 404).
    const wsHubOrigin = hubProc.baseUrl.replace(/^http/, 'ws');
    for (const pluginId of ['terminal', 'preview', 'screen'] as const) {
      const status = await connectWsExpectRejected(`${wsHubOrigin}/api/plugins/${pluginId}/ws`);
      assert.ok(
        status === 401 || status === 403,
        `WS route /api/plugins/${pluginId}/ws must be registered and reject unauth with 401/403 (got ${status})`,
      );
    }

    // 5. Verify compact default stays bounded (<= 22 tools) AND full mode exposes ZERO duplicates across all plugins.
    const [compactRwTools, readTools, rwTools] = await Promise.all([
      discoverMcpTools('read-write', hubProc.env),
      discoverMcpTools('read', hubProc.env, 'full'),
      discoverMcpTools('read-write', hubProc.env, 'full'),
    ]);
    assert.ok(
      compactRwTools.length <= 22,
      `Expected compact MCP tools <= 22 with all plugins loaded, got ${compactRwTools.length}`,
    );
    assert.ok(compactRwTools.some((tool) => tool.name === 'pier_tools_search'));
    assert.ok(compactRwTools.some((tool) => tool.name === 'pier_tool_call'));
    const readNames = readTools.map((tool) => tool.name);
    const rwNames = rwTools.map((tool) => tool.name);
    assert.equal(
      new Set(readNames).size,
      readNames.length,
      'Duplicate MCP read tool names detected',
    );
    assert.equal(
      new Set(rwNames).size,
      rwNames.length,
      'Duplicate MCP read-write tool names detected',
    );
    for (const expectedTool of [
      'matters_list',
      'matter_context',
      'preview_targets',
      'usage_summary',
      'files_tree',
      'files_read',
      'git_status',
      'git_diff',
      'cron_list',
    ]) {
      assert.ok(readNames.includes(expectedTool), `MCP read tools missing ${expectedTool}`);
    }
    for (const expectedWriteTool of ['matter_dispatch', 'cron_upsert', 'cron_run']) {
      assert.ok(
        rwNames.includes(expectedWriteTool),
        `MCP read-write tools missing ${expectedWriteTool}`,
      );
      assert.ok(
        !readNames.includes(expectedWriteTool),
        `MCP read mode must exclude write tool ${expectedWriteTool}`,
      );
    }

    // 6. Verify all 8 CLI subcommands register cleanly with ZERO name conflicts.
    const rootHelp = (
      await execFileAsync(process.execPath, [cliEntry, '--help'], { env: hubProc.env })
    ).stdout;
    const seenCliCommands = new Set<string>();
    for (const spec of ALL_OFFICIAL_PLUGIN_SPECS) {
      assert.equal(
        seenCliCommands.has(spec.cliCommand),
        false,
        `Duplicate plugin CLI command: ${spec.cliCommand}`,
      );
      seenCliCommands.add(spec.cliCommand);
      assert.match(
        rootHelp,
        new RegExp(`\\b${spec.cliCommand}\\b`),
        `pier --help missing subcommand ${spec.cliCommand}`,
      );
      const subHelp = await execFileAsync(process.execPath, [cliEntry, spec.cliCommand, '--help'], {
        env: hubProc.env,
      });
      assert.ok(subHelp.stdout.length > 0, `pier ${spec.cliCommand} --help returned empty output`);
    }

    // 7. Real Playwright browser 4-quadrant E2E (1440x900 & 390x844 x light & dark).
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
    });

    const quadrants = [
      {
        name: 'desktop-light',
        viewport: { width: 1440, height: 900 },
        theme: 'light' as const,
        mobile: false,
      },
      {
        name: 'desktop-dark',
        viewport: { width: 1440, height: 900 },
        theme: 'dark' as const,
        mobile: false,
      },
      {
        name: 'mobile-light',
        viewport: { width: 390, height: 844 },
        theme: 'light' as const,
        mobile: true,
      },
      {
        name: 'mobile-dark',
        viewport: { width: 390, height: 844 },
        theme: 'dark' as const,
        mobile: true,
      },
    ];
    const sidePaneOrder = ['terminal', 'preview', 'files', 'git', 'screen'] as const;
    const workspaceViews = [
      { pluginId: 'cron', viewId: 'automations', secondary: false },
      { pluginId: 'usage', viewId: 'dashboard', secondary: true },
    ] as const;

    const quadrantMetrics: Array<{
      quadrant: string;
      api200Count: number;
      consoleErrors: number;
      pageErrors: number;
      maxOverflowPx: number;
    }> = [];

    for (const q of quadrants) {
      const context = await browser.newContext({ viewport: q.viewport });
      await context.addInitScript((themeValue: string) => {
        window.localStorage.setItem('ai-pier.theme', themeValue);
      }, q.theme);
      const page = await context.newPage();

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const badApiResponses: string[] = [];
      let api200Count = 0;
      let maxOverflowPx = 0;

      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });
      page.on('pageerror', (err) => {
        pageErrors.push(err instanceof Error ? err.stack || err.message : String(err));
      });
      page.on('response', (res) => {
        let pathname = '';
        try {
          pathname = new URL(res.url()).pathname;
        } catch {
          return;
        }
        if (!pathname.startsWith('/api/')) return;
        const status = res.status();
        if (status === 200 || status === 201 || status === 304) {
          api200Count += 1;
        } else {
          badApiResponses.push(`${res.request().method()} ${pathname} -> ${status}`);
        }
      });

      const assertNoHorizontalOverflow = async (stepLabel: string) => {
        const metrics = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          bodyScrollWidth: document.body.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        const overflow = Math.max(
          metrics.scrollWidth - metrics.clientWidth,
          metrics.bodyScrollWidth - metrics.innerWidth,
        );
        if (overflow > maxOverflowPx) maxOverflowPx = overflow;
        assert.ok(
          overflow <= 1,
          `[${q.name}] Horizontal overflow (${overflow}px) at "${stepLabel}": ${JSON.stringify(metrics)}`,
        );
      };

      try {
        await page.goto(`${hubProc.baseUrl}/#token=${encodeURIComponent(hubProc.token)}`, {
          waitUntil: 'domcontentloaded',
        });

        // Confirm theme applied and all 8 plugins loaded with zero conflicts.
        await page.waitForFunction(
          (expectedTheme: string) => document.documentElement.dataset.theme === expectedTheme,
          q.theme,
          { timeout: 15_000 },
        );

        if (q.mobile) {
          // Mobile lands on the session list root; push the Home Composer, then return to inspect Matters tree.
          await openMobileCompose(page);
          await page.waitForSelector('[data-testid="home-composer"]', { timeout: 15_000 });
          await assertNoHorizontalOverflow('home-composer');
          await openMobileSessionList(page);
        }

        // Verify Matters sidebar renders our seeded Matter.
        await page.waitForSelector('aside.sidebar [data-plugin="matters"]', { timeout: 15_000 });
        await page.waitForFunction(
          () =>
            document
              .querySelector('aside.sidebar [data-plugin="matters"]')
              ?.textContent?.includes('v0.11 Integration Matter') ?? false,
          undefined,
          { timeout: 15_000 },
        );
        await assertNoHorizontalOverflow('matters-sidebar');

        // Wait for primary WorkspaceView (cron) and the secondary Usage view surface.
        const moreViewsBtn = page.locator('[data-testid="nav-more-views-trigger"]');
        if (q.mobile) {
          await page.waitForSelector(
            '[data-testid="mobile-tabbar"] [data-plugin="cron"][data-workspace-view-tab="automations"]',
            { timeout: 15_000 },
          );
          assert.equal(
            await page.locator('[data-testid="mobile-tabbar"] [data-plugin="usage"]').count(),
            0,
            `[${q.name}] Secondary usage view must not occupy the mobile tab strip`,
          );
          await page.getByTestId('mobile-tab-more').click();
          await page.getByTestId('mobile-more-page').waitFor();
          await page.waitForSelector(
            '[data-testid="mobile-more-page"] [data-plugin="usage"][data-workspace-view-tab="dashboard"]',
            { timeout: 10_000 },
          );
        } else {
          await Promise.all([
            page.waitForSelector(
              '.nav-rail-group[role="tablist"] [data-plugin="cron"][data-workspace-view-tab="automations"]',
              { timeout: 15_000 },
            ),
            page.waitForSelector('[data-testid="nav-more-views-trigger"]', {
              timeout: 15_000,
            }),
          ]);
          // Confirm secondary Usage view does not crowd the primary top tab strip.
          assert.equal(
            await page.locator('.nav-rail-group[role="tablist"] [data-plugin="usage"]').count(),
            0,
            `[${q.name}] Secondary usage view must not occupy primary top nav strip`,
          );
          // Open "More" menu once to inspect secondary view registration without conflicts.
          await moreViewsBtn.click();
          await page.waitForSelector(
            '[data-testid="nav-more-views-menu"] [data-plugin="usage"][data-workspace-view-tab="dashboard"]',
            { timeout: 10_000 },
          );
        }
        const viewTabIds = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('[data-workspace-view-tab]')].map(
            (el) => `${el.dataset.plugin}:${el.dataset.workspaceViewTab}`,
          ),
        );
        assert.equal(
          new Set(viewTabIds).size,
          viewTabIds.length,
          `[${q.name}] Duplicate WorkspaceView IDs: ${viewTabIds.join(', ')}`,
        );
        assert.ok(
          viewTabIds.includes('usage:dashboard'),
          `[${q.name}] Missing usage workspace view in More surface`,
        );
        assert.ok(
          viewTabIds.includes('cron:automations'),
          `[${q.name}] Missing cron workspace view in primary nav`,
        );
        if (q.mobile) {
          await page.getByTestId('mobile-tab-console').click();
          await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
        } else {
          await page.keyboard.press('Escape');
          await page.waitForSelector('[data-testid="nav-more-views-menu"]', {
            state: 'hidden',
            timeout: 5_000,
          });
        }

        // Select the local session inside the Matters sidebar to activate the collapsed Tools menu for all 5 SidePane plugins.
        const sessionBtn = page
          .locator(`[data-testid="session-row"][data-session-id="${localSessionId}"]`)
          .first();
        await sessionBtn.click();
        const toolsTrigger = page.locator('[data-testid="plugin-sidepane-tools-trigger"]');
        await toolsTrigger.waitFor({ timeout: 15_000 });

        // Verify ThreadHeader layout health: title visible, actions within bounds, desktop back button hidden, nav-rail bottom clearance.
        const headerMetrics = await page.evaluate(() => {
          const head = document.querySelector<HTMLElement>('.thread-head');
          const title = document.querySelector<HTMLElement>('[data-testid="thread-title"]');
          const actions = document.querySelector<HTMLElement>('.thread-head-actions');
          const back = document.querySelector<HTMLElement>('.thread-head .back');
          const navBtns = [...document.querySelectorAll<HTMLElement>('.nav-rail .rail-btn')];
          const lastNavBtn = navBtns[navBtns.length - 1];
          const headRect = head?.getBoundingClientRect();
          const titleRect = title?.getBoundingClientRect();
          const actionsRect = actions?.getBoundingClientRect();
          const lastNavRect = lastNavBtn?.getBoundingClientRect();
          return {
            headRight: headRect?.right ?? 0,
            titleWidth: titleRect?.width ?? 0,
            titleRight: titleRect?.right ?? 0,
            actionsLeft: actionsRect?.left ?? 0,
            actionsRight: actionsRect?.right ?? 0,
            backDisplay: back ? getComputedStyle(back).display : 'none',
            navBottomGap: lastNavRect ? window.innerHeight - lastNavRect.bottom : 0,
            navMeshCount: document.querySelectorAll(
              '.nav-rail [aria-label="网状协作"], .nav-rail [aria-label="Mesh Collaboration"]',
            ).length,
            navDemoShowcaseCount: document.querySelectorAll(
              '.nav-rail [aria-label="开放底座"], .nav-rail [aria-label="Open Substrate"], .nav-rail [aria-label="能力样板间"], .nav-rail [aria-label="Interactive Showcase"]',
            ).length,
            headerMeshCount: document.querySelectorAll('.thread-head .thread-action-mesh').length,
          };
        });
        assert.equal(
          headerMetrics.navMeshCount,
          0,
          `[${q.name}] Real workspace nav rail must not show Mesh tab`,
        );
        assert.equal(
          headerMetrics.navDemoShowcaseCount,
          0,
          `[${q.name}] Real workspace nav rail must not show Demo/Protocol showcase buttons`,
        );
        assert.equal(
          headerMetrics.headerMeshCount,
          0,
          `[${q.name}] Real workspace thread header must not show Mesh action button`,
        );
        assert.ok(
          headerMetrics.titleWidth >= 80,
          `[${q.name}] Thread title crushed (${headerMetrics.titleWidth}px)`,
        );
        assert.ok(
          headerMetrics.actionsRight <= headerMetrics.headRight + 1,
          `[${q.name}] Thread header actions clipped past right edge (${headerMetrics.actionsRight} > ${headerMetrics.headRight})`,
        );
        if (!q.mobile) {
          assert.equal(
            headerMetrics.backDisplay,
            'none',
            `[${q.name}] Desktop back arrow must be hidden`,
          );
          assert.ok(
            headerMetrics.titleRight <= headerMetrics.actionsLeft + 2,
            `[${q.name}] Title overlaps header actions (${headerMetrics.titleRight} > ${headerMetrics.actionsLeft})`,
          );
          assert.ok(
            headerMetrics.navBottomGap >= 8,
            `[${q.name}] Far-left nav rail bottom item too close to viewport edge (${headerMetrics.navBottomGap}px)`,
          );
        }

        // Open Tools dropdown and verify all 5 right SidePane plugins (including dynamically probed Git) register with zero conflicts.
        await toolsTrigger.click();
        await page.waitForSelector('[data-testid="plugin-sidepane-tools-menu"]', {
          timeout: 10_000,
        });
        await Promise.all(
          sidePaneOrder.map((tabId) =>
            page.waitForSelector(
              `[data-testid="plugin-sidepane-tools-menu"] [data-testid="plugin-sidepane-trigger"][data-sidepane-tab="${tabId}"]`,
              { timeout: 15_000 },
            ),
          ),
        );
        const sidePaneTabIds = await page.evaluate(() =>
          [
            ...document.querySelectorAll<HTMLElement>(
              '[data-testid="plugin-sidepane-tools-menu"] [data-testid="plugin-sidepane-trigger"]',
            ),
          ].map((el) => el.dataset.sidepaneTab ?? ''),
        );
        assert.equal(
          new Set(sidePaneTabIds).size,
          sidePaneTabIds.length,
          `[${q.name}] Duplicate SidePane Tab IDs: ${sidePaneTabIds.join(', ')}`,
        );
        for (const tabId of sidePaneOrder) {
          assert.ok(
            sidePaneTabIds.includes(tabId),
            `[${q.name}] Missing SidePane trigger for "${tabId}" (found: ${sidePaneTabIds.join(', ')})`,
          );
        }
        await assertNoHorizontalOverflow('session-selected');

        // Sequentially open/switch all 5 SidePane tabs via Tools dropdown: terminal, preview, files, git, screen.
        for (const tabId of sidePaneOrder) {
          if (q.mobile) {
            const paneVisible = await page
              .locator('[data-testid="pier-side-pane"]')
              .isVisible()
              .catch(() => false);
            if (paneVisible) {
              const closeBtn = page.locator('[data-testid="side-pane-close"]').first();
              if (await closeBtn.isVisible().catch(() => false)) {
                await closeBtn.click();
              } else {
                await page.locator('[data-testid="side-pane-back"]').first().click();
              }
              await page.waitForSelector('[data-testid="pier-side-pane"]', {
                state: 'hidden',
                timeout: 10_000,
              });
            }
          }
          const menuVisible = await page
            .locator('[data-testid="plugin-sidepane-tools-menu"]')
            .isVisible()
            .catch(() => false);
          if (!menuVisible) {
            await toolsTrigger.click();
            await page.waitForSelector('[data-testid="plugin-sidepane-tools-menu"]', {
              timeout: 10_000,
            });
          }
          const trigger = page.locator(
            `[data-testid="plugin-sidepane-tools-menu"] [data-testid="plugin-sidepane-trigger"][data-sidepane-tab="${tabId}"]`,
          );
          await trigger.click();
          await page.waitForSelector(`[data-testid="pier-side-pane"] [data-plugin="${tabId}"]`, {
            timeout: 15_000,
          });
          // Wait briefly for plugin mount queries to settle.
          await delay(300);
          await assertNoHorizontalOverflow(`sidepane-${tabId}`);
        }

        // On desktop, verify balanced split-pane proportions (center thread >= 460px) and open-tool badge count.
        if (!q.mobile) {
          const splitMetrics = await page.evaluate(() => {
            const thread = document.querySelector<HTMLElement>('.shell-workspace > main.thread');
            const pane = document.querySelector<HTMLElement>('[data-testid="pier-side-pane"]');
            const title = document.querySelector<HTMLElement>('[data-testid="thread-title"]');
            const badge = document.querySelector<HTMLElement>(
              '[data-testid="plugin-sidepane-tools-count"]',
            );
            return {
              threadWidth: thread?.getBoundingClientRect().width ?? 0,
              paneWidth: pane?.getBoundingClientRect().width ?? 0,
              titleWidth: title?.getBoundingClientRect().width ?? 0,
              badgeText: badge?.textContent?.trim() ?? '',
            };
          });
          assert.ok(
            splitMetrics.threadWidth >= 460,
            `[${q.name}] Center thread too narrow with side pane open (${splitMetrics.threadWidth}px)`,
          );
          assert.ok(
            splitMetrics.paneWidth >= 340 && splitMetrics.paneWidth <= 540,
            `[${q.name}] Default side pane width out of balanced range (${splitMetrics.paneWidth}px)`,
          );
          assert.ok(
            splitMetrics.titleWidth >= 80,
            `[${q.name}] Thread title crushed when side pane open (${splitMetrics.titleWidth}px)`,
          );
          assert.equal(splitMetrics.badgeText, '5', `[${q.name}] Expected Tools open badge = 5`);
        }

        // Verify tab switching inside PierSidePane without closing (switch back to files & git).
        for (const label of ['文件', 'Git']) {
          const tabButton = page
            .locator('[data-testid="side-pane-tab"]')
            .filter({ hasText: label })
            .first();
          if (await tabButton.isVisible().catch(() => false)) {
            await tabButton.click();
            await delay(150);
          }
        }

        // Close SidePane before inspecting full-screen WorkspaceViews.
        const closePaneBtn = page.locator('[data-testid="side-pane-close"]').first();
        if (await closePaneBtn.isVisible().catch(() => false)) {
          await closePaneBtn.click();
        }

        // Switch through both WorkspaceViews: primary cron (automations) and secondary usage (dashboard via More surface).
        if (q.mobile) await openMobileSessionList(page);
        for (const vw of workspaceViews) {
          if (q.mobile) {
            if (vw.secondary) {
              await page.getByTestId('mobile-tab-more').click();
              await page.getByTestId('mobile-more-page').waitFor();
              await page
                .locator(
                  `[data-testid="mobile-more-page"] [data-plugin="${vw.pluginId}"][data-workspace-view-tab="${vw.viewId}"]`,
                )
                .click();
            } else {
              await page
                .locator(
                  `[data-testid="mobile-tabbar"] [data-plugin="${vw.pluginId}"][data-workspace-view-tab="${vw.viewId}"]`,
                )
                .click();
            }
          } else if (vw.secondary) {
            await moreViewsBtn.click();
            await page.waitForSelector('[data-testid="nav-more-views-menu"]', { timeout: 10_000 });
            await page
              .locator(
                `[data-testid="nav-more-views-menu"] [data-plugin="${vw.pluginId}"][data-workspace-view-tab="${vw.viewId}"]`,
              )
              .click();
            await page.waitForSelector(
              `[data-plugin="${vw.pluginId}"][data-workspace-view="${vw.viewId}"]`,
              { timeout: 15_000 },
            );
            assert.equal(
              await moreViewsBtn.getAttribute('data-active'),
              'true',
              `[${q.name}] More trigger must show active state when secondary view "${vw.viewId}" is open`,
            );
          } else {
            await page
              .locator(`[data-plugin="${vw.pluginId}"][data-workspace-view-tab="${vw.viewId}"]`)
              .click();
          }
          await page.waitForSelector(
            `[data-plugin="${vw.pluginId}"][data-workspace-view="${vw.viewId}"]`,
            { timeout: 15_000 },
          );
          if (vw.pluginId === 'cron') {
            await page.waitForFunction(
              () =>
                document
                  .querySelector('[data-plugin="cron"][data-workspace-view="automations"]')
                  ?.textContent?.includes('v0.11 Nightly Check') ?? false,
              undefined,
              { timeout: 15_000 },
            );
          }
          await delay(300);
          await assertNoHorizontalOverflow(`workspace-view-${vw.pluginId}`);
        }

        // Verify secondary Usage view is also auto-registered in the Command Palette and opens via unified top search trigger.
        if (q.mobile) {
          await page.getByTestId('mobile-tab-console').click();
          await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
          assert.equal(await page.getByTestId('mobile-tab-search').count(), 0);
        } else {
          await page.locator('.nav-rail-group [role="tab"]').first().click();
          await delay(150);
        }
        await page.locator('[data-testid="command-palette-trigger"]').click();
        await page.waitForSelector('[data-testid="command-palette-dialog"][open]', {
          timeout: 10_000,
        });
        await page.fill('[data-testid="command-palette-search"]', '用量');
        const usageCmd = page.locator(
          '[data-testid="plugin-command-item"][data-plugin="usage"][data-command-id="open-workspace-view:dashboard"]',
        );
        await usageCmd.waitFor({ state: 'visible', timeout: 5_000 });
        await usageCmd.click();
        await page.waitForSelector('[data-plugin="usage"][data-workspace-view="dashboard"]', {
          timeout: 15_000,
        });

        // Return cleanly to Console view and confirm Matters sidebar still healthy.
        if (q.mobile) {
          await page.getByTestId('mobile-tab-console').click();
          await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
        } else {
          await page.locator('.nav-rail-group [role="tab"]').first().click();
        }
        await delay(200);
        await assertNoHorizontalOverflow('console-return');

        assert.deepEqual(
          consoleErrors,
          [],
          `[${q.name}] Expected zero console.error messages, saw:\n${consoleErrors.join('\n')}`,
        );
        assert.deepEqual(
          pageErrors,
          [],
          `[${q.name}] Expected zero uncaught pageerror exceptions, saw:\n${pageErrors.join('\n')}`,
        );
        assert.deepEqual(
          badApiResponses,
          [],
          `[${q.name}] Expected all /api/ responses to succeed (200/201/304), saw:\n${badApiResponses.join('\n')}`,
        );
        assert.ok(
          api200Count > 0,
          `[${q.name}] Expected live /api/ requests during workbench session`,
        );

        quadrantMetrics.push({
          quadrant: q.name,
          api200Count,
          consoleErrors: consoleErrors.length,
          pageErrors: pageErrors.length,
          maxOverflowPx,
        });
      } finally {
        await context.close();
      }
    }

    // Collect any active terminal PTY PIDs spawned during Playwright walkthrough before shutting down.
    const activeTerms = await hubApi.requestJson<{
      terminals: Array<{ id: string; pid?: number }>;
    }>('/api/plugins/terminal/sessions');
    const ptyPids = activeTerms.terminals
      .map((term) => term.pid)
      .filter((pid): pid is number => typeof pid === 'number' && pid > 0);

    await browser.close();

    // 8. Graceful shutdown of both remote DeviceNode and Hub: confirm exit code 0, zero hanging timers/handles/PTYs.
    const nodeShutdown = await nodeProc.stopGracefully();
    assert.equal(
      nodeShutdown.code,
      0,
      `Remote DeviceNode must exit cleanly with code 0 (got code=${nodeShutdown.code}, signal=${nodeShutdown.signal})`,
    );
    const hubShutdown = await hubProc.stopGracefully();
    assert.equal(
      hubShutdown.code,
      0,
      `Hub pier serve must exit cleanly with code 0 (got code=${hubShutdown.code}, signal=${hubShutdown.signal})`,
    );

    for (const pid of ptyPids) {
      await waitFor(() => !isPidAlive(pid), `terminal PTY pid ${pid} reaped after shutdown`, 5_000);
    }

    console.log(
      '[v0.11 all-plugins E2E summary]',
      JSON.stringify({
        plugins: registeredPlugins.map((p) => p.id),
        mcpReadTools: readTools.length,
        mcpReadWriteTools: rwTools.length,
        quadrants: quadrantMetrics,
        hubShutdownMs: hubShutdown.elapsedMs,
        nodeShutdownMs: nodeShutdown.elapsedMs,
      }),
    );
  },
);

test(
  'in-process Hub loading all 8 official plugins releases all timers and handles on close()',
  { timeout: 30_000 },
  async (t: TestContext) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-v011-inproc-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));

    const beforeResources = process.getActiveResourcesInfo();
    const hub = await createPierHub({
      stateDir,
      plugins: [
        createMattersPlugin(),
        createTerminalPlugin({ shell: '/bin/sh' }),
        createPreviewPlugin(),
        createUsagePlugin(),
        createFilesPlugin(),
        createGitPlugin(),
        createScreenPlugin(),
        createCronPlugin(),
      ],
      webRoot: resolve('apps/web/dist'),
    });
    const baseUrl = await hub.listen();
    const api = new PierClient({ baseUrl, token: hub.masterToken });
    const plugins = await api.plugins();
    assert.equal(plugins.length, 8);
    await hub.close();
    await delay(100);

    const afterResources = process.getActiveResourcesInfo();
    const countByType = (list: string[]) => {
      const counts = new Map<string, number>();
      for (const item of list) counts.set(item, (counts.get(item) ?? 0) + 1);
      return counts;
    };
    const beforeMap = countByType(beforeResources);
    const afterMap = countByType(afterResources);
    for (const resourceType of ['Timeout', 'TCPServerWrap', 'PipeWrap']) {
      assert.ok(
        (afterMap.get(resourceType) ?? 0) <= (beforeMap.get(resourceType) ?? 0),
        `Leaked ${resourceType} after closing 8-plugin Hub: before=${beforeMap.get(resourceType) ?? 0}, after=${afterMap.get(resourceType) ?? 0}`,
      );
    }
  },
);
