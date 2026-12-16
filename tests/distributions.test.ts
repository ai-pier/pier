import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type {
  PierWorkspace,
  DeviceInvitation,
  WorkspaceDeviceInventory,
  WorkspaceDiscovery,
} from '../packages/sdk/src/index.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = process.env.PIER_PACKAGE_VERSION || '0.1.0';

async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 15_000;
  while (!(await check())) {
    assert.ok(Date.now() < end, 'expected the installed Pier services to finish connecting');
    await delay(100);
  }
}

test(
  'installed CLI and an independent typed SDK consumer share the device registration flow',
  {
    skip: process.env.PIER_TEST_DISTRIBUTION !== '1',
    timeout: 120_000,
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'pier-consumer-'));
    const children: {
      child: ReturnType<typeof spawn>;
      closed: Promise<[number | null, string | null]>;
    }[] = [];
    t.after(async () => {
      for (const { child, closed } of children) {
        child.stdin?.end();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        await closed;
      }
      await rm(directory, { recursive: true, force: true });
    });
    function command(program: string, args: string[], env = process.env) {
      const child = spawn(program, args, { cwd: directory, env, stdio: ['pipe', 'pipe', 'pipe'] });
      const closed = once(child, 'close') as Promise<[number | null, string | null]>;
      children.push({ child, closed });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      return { child, closed, stdout: () => stdout, stderr: () => stderr };
    }
    async function exec(program: string, args: string[], env = process.env, stdin = '') {
      const process = command(program, args, env);
      process.child.stdin.end(stdin);
      const code = (await process.closed)[0];
      const diagnostics = args[0]?.endsWith('/typescript/bin/tsc')
        ? process.stdout() + process.stderr()
        : process.stderr();
      assert.equal(code, 0, diagnostics);
      return process.stdout();
    }
    await writeFile(
      join(directory, 'package.json'),
      '{"name":"pier-sdk-consumer","private":true,"type":"module"}\n',
    );
    const artifacts = ['cli', 'sdk', 'core', 'hub', 'react', 'vue', 'plugin-matters'].map((name) =>
      join(root, 'dist/packages', `ai-pier-${name}-${version}.tgz`),
    );
    await exec('npm', ['install', '--no-audit', '--no-fund', '@types/react@^19', ...artifacts]);
    const bin = join(directory, 'node_modules/.bin/pier');
    assert.match(await exec(bin, ['--help']), /start.*启动工作区/);
    await writeFile(
      join(directory, 'consumer.mts'),
      `
    import { text } from 'node:stream/consumers';
    import { openLocalPier } from '@ai-pier/sdk/local';
    import { createSharedEventStream, type PierClient, type SharedEventStream } from '@ai-pier/sdk';
    import { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
    import { runtimeProtocolVersion, type RuntimeExtension } from '@ai-pier/core/runtime';
    import {
      createPierHub,
      createPierNode,
      createWebhookHubPolicy,
      normalizeWebhookForwardHeaders,
      type HubAuthPolicy,
    } from '@ai-pier/hub';
    import type {
      PierSessionEmbedProps as ReactEmbedProps,
      PierSessionPickerProps as ReactPickerProps,
    } from '@ai-pier/react';
    import { pierHtmlRuntimePlugin as reactVitePlugin } from '@ai-pier/react/vite';
    import type {
      MessageFlowProps as VueMessageFlowProps,
      PierSessionEmbedProps as VueEmbedProps,
      PierSessionPickerProps as VuePickerProps,
    } from '@ai-pier/vue';
    import { pierHtmlRuntimePlugin as vueVitePlugin } from '@ai-pier/vue/vite';
    import { type PierPlugin } from '@ai-pier/core/plugin';
    import { createMattersPlugin, MattersClient } from '@ai-pier/plugin-matters';
    import { QueryClient } from '@tanstack/query-core';
    const _hubFactory: typeof createPierHub = createPierHub;
    const _nodeFactory: typeof createPierNode = createPierNode;
    const _webhookPolicy: typeof createWebhookHubPolicy = createWebhookHubPolicy;
    const _policyCheck: HubAuthPolicy = { allowedOrigins: ['https://app.example.com'] };
    const client: PierClient = openLocalPier();
    const plugin:PierPlugin=createMattersPlugin()
    const pluginOptions:Parameters<typeof createPierHub>[0]={stateDir:'./state',plugins:[plugin]}
    void [pluginOptions,new MattersClient(client)]
    // Structural compatibility: PierClient from @ai-pier/sdk passes directly to React & Vue embed props.
    const _reactEmbedCheck: ReactEmbedProps = { client, sessionId: 'test', onOpenMention: () => {} };
    const _reactPickerCheck: ReactPickerProps = { client };
    const _vueFlowCheck: VueMessageFlowProps = {
      sessionId: 'test',
      messages: [],
      onOpenMention: () => {},
    };
    const _vueEmbedCheck: VueEmbedProps = { client, sessionId: 'test', onOpenMention: () => {} };
    const _vuePickerCheck: VuePickerProps = { client };
    const _sharedStream: SharedEventStream = createSharedEventStream(client);
    const _vitePlugins = [reactVitePlugin(), vueVitePlugin({ outDir: 'assets/pier-html' })];
    const _forwardHeaders = normalizeWebhookForwardHeaders(['X-Lane']);
    void [_hubFactory, _nodeFactory, _webhookPolicy, _policyCheck, _reactEmbedCheck, _reactPickerCheck, _vueFlowCheck, _vueEmbedCheck, _vuePickerCheck, _sharedStream, _vitePlugins, _forwardHeaders];
    createPierLifecycle(client, new QueryClient(), { scope: 'consumer' });
    const version: RuntimeExtension['protocolVersion'] = runtimeProtocolVersion;
    if (version !== 1) throw new Error('Unexpected contract version');
    const action = process.argv[2];
    const result = action === 'register'
      ? await client.registerDevice((await text(process.stdin)).trim())
      : action === 'invite'
        ? await client.deviceInvitation(process.argv[3])
        : await client.workspaceDevices({ ifRevision: process.argv[3] });
    console.log(JSON.stringify(result));
  `,
    );
    await exec(process.execPath, [
      join(root, 'node_modules/typescript/bin/tsc'),
      '--strict',
      '--noEmit',
      '--target',
      'es2022',
      '--module',
      'nodenext',
      '--typeRoots',
      join(root, 'node_modules/@types'),
      'consumer.mts',
    ]);

    async function profile(name: string) {
      const base = join(directory, name);
      await mkdir(base);
      const profiles = Object.fromEntries(
        ['PIER_CLAUDE_HOME', 'CODEX_HOME'].map((key) => [key, join(base, key)]),
      );
      await Promise.all(Object.values(profiles).map((path) => mkdir(path)));
      const reservation = createServer().listen(0, '127.0.0.1');
      await once(reservation, 'listening');
      const addr = reservation.address();
      assert.ok(addr && typeof addr !== 'string');
      await new Promise<void>((resolve) => reservation.close(() => resolve()));
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...profiles,
        PIER_PORT: String(addr.port),
        PIER_STATE_DIR: join(base, 'state'),
        PIER_PROJECTS: JSON.stringify([base]),
        PIER_LOG_LEVEL: 'warn',
      };
      // This test exercises installed device tooling without launching the host's native Codex.
      env.PIER_CODEX_ENDPOINT = 'unix://' + join(base, 'inactive-codex.sock');
      delete env.PIER_PUBLIC_CERT;
      delete env.PIER_RUNTIME_CONFIG;
      return { env, url: `http://127.0.0.1:${addr.port}` };
    }
    async function start(env: NodeJS.ProcessEnv, closeInput: boolean) {
      const instance = command(bin, ['start', '--no-open'], env);
      if (closeInput) instance.child.stdin.end();
      await until(() => {
        assert.equal(instance.child.exitCode, null, instance.stderr());
        return instance.stdout().includes('Pier 正在运行');
      });
      return instance;
    }

    const center = await profile('center');
    const node = await profile('node');
    await start(center.env, true);
    const remote = await start(node.env, true);
    const consumer = (env: NodeJS.ProcessEnv, args: string[], stdin?: string) =>
      exec(process.execPath, ['consumer.mts', ...args], env, stdin);
    const invitation: DeviceInvitation = JSON.parse(
      await consumer(center.env, ['invite', center.url]),
    );
    await consumer(node.env, ['register'], invitation.link + '\n');
    async function workspace(): Promise<PierWorkspace> {
      return JSON.parse(await exec(bin, ['devices'], center.env));
    }
    await until(async () => (await workspace()).devices[0]?.online === true);
    const deviceId = (await workspace()).devices[0].id;
    const inventory: WorkspaceDiscovery<WorkspaceDeviceInventory> = JSON.parse(
      await exec(bin, ['workspace-devices'], node.env),
    );
    assert.ok(inventory.changed);
    assert.deepEqual(
      inventory.devices.map(({ id }) => id),
      [inventory.workspaceId, deviceId],
    );
    assert.deepEqual(JSON.parse(await consumer(node.env, ['inventory', inventory.revision])), {
      changed: false,
      revision: inventory.revision,
    });
    const result = JSON.parse(
      await exec(
        bin,
        ['find', '--workspace', '--device', inventory.workspaceId, 'no matching title'],
        node.env,
      ),
    );
    assert.equal(result.workspaceId, inventory.workspaceId);
    assert.deepEqual(result.sessions, []);
    const html = await (await fetch(center.url)).text();
    const script = html.match(/src="(\/assets\/main-[^"]+)"/)?.[1];
    assert.ok(script);
    assert.equal((await fetch(center.url + script)).ok, true);
    const catalog = JSON.parse(await exec(bin, ['list'], node.env));
    assert.deepEqual(catalog.issues, []);

    remote.child.kill('SIGINT');
    assert.equal((await remote.closed)[0], 0);
    await until(async () => (await workspace()).devices[0]?.online === false);
    await start(node.env, false);
    await until(async () => (await workspace()).devices[0]?.online === true);
    assert.equal((await workspace()).devices[0].id, deviceId);
  },
);
