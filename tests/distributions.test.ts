import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { bundledPluginDisplay } from '../plugins/catalog.ts';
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
    timeout: 300_000,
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
    function command(program: string, args: string[], env = process.env, cwd = directory) {
      const child = spawn(program, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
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
    async function exec(
      program: string,
      args: string[],
      env = process.env,
      stdin = '',
      cwd = directory,
    ) {
      const process = command(program, args, env, cwd);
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
    const officialPluginIds = Object.keys(bundledPluginDisplay);
    const allPackageNames = [
      'core',
      'sdk',
      'hub',
      'react',
      'vue',
      'cli',
      'setup',
      ...officialPluginIds.map((id) => 'plugin-' + id),
    ];
    const tarballs = await readdir(join(root, 'dist/packages'));
    assert.equal(
      tarballs.filter((name) => name.endsWith(`-${version}.tgz`)).length,
      allPackageNames.length,
    );
    for (const name of allPackageNames) {
      const tgz = join(root, 'dist/packages', `ai-pier-${name}-${version}.tgz`);
      assert.equal(existsSync(tgz), true, `missing distribution tarball: ${tgz}`);
    }
    const artifacts = allPackageNames
      .filter((name) => name !== 'setup')
      .map((name) => join(root, 'dist/packages', `ai-pier-${name}-${version}.tgz`));
    await exec('npm', ['install', '--no-audit', '--no-fund', '@types/react@^19', ...artifacts]);
    for (const rel of [
      'node_modules/@ai-pier/sdk/plugins.js',
      'node_modules/@ai-pier/sdk/plugins.d.ts',
      'node_modules/@ai-pier/sdk/vite.js',
      'node_modules/@ai-pier/sdk/vite.d.ts',
      'node_modules/@ai-pier/sdk/assets/pier-html/worker.js',
      'node_modules/@ai-pier/sdk/assets/pier-html/quickjs.wasm',
      'node_modules/@ai-pier/sdk/assets/pier-html/frame.js',
      'node_modules/@ai-pier/sdk/assets/pier-html/frame.html',
      'node_modules/@ai-pier/react/index.js',
      'node_modules/@ai-pier/react/index.d.ts',
      'node_modules/@ai-pier/react/styles.css',
      'node_modules/@ai-pier/react/primitives.css',
      'node_modules/@ai-pier/vue/index.js',
      'node_modules/@ai-pier/vue/index.d.ts',
      'node_modules/@ai-pier/vue/styles.css',
      'node_modules/@ai-pier/vue/primitives.css',
      'node_modules/@ai-pier/plugin-matters/dist/ui/index.js',
      'node_modules/@ai-pier/plugin-matters/dist/ui/index.d.ts',
      'node_modules/@ai-pier/plugin-matters/dist/ui/matter-panel.css',
      'node_modules/@ai-pier/plugin-matters/skills/pier-matters/SKILL.md',
      'node_modules/@ai-pier/plugin-terminal/dist/index.js',
      'node_modules/@ai-pier/plugin-terminal/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-terminal/web/entry.js',
      'node_modules/@ai-pier/plugin-terminal/SKILL.md',
      'node_modules/@ai-pier/plugin-preview/dist/index.js',
      'node_modules/@ai-pier/plugin-preview/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-preview/web/entry.js',
      'node_modules/@ai-pier/plugin-preview/SKILL.md',
      'node_modules/@ai-pier/plugin-usage/dist/index.js',
      'node_modules/@ai-pier/plugin-usage/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-usage/dist/ui/index.js',
      'node_modules/@ai-pier/plugin-usage/dist/vue/index.js',
      'node_modules/@ai-pier/plugin-usage/web/entry.js',
      'node_modules/@ai-pier/plugin-usage/SKILL.md',
      'node_modules/@ai-pier/plugin-files/dist/index.js',
      'node_modules/@ai-pier/plugin-files/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-files/web/entry.js',
      'node_modules/@ai-pier/plugin-files/SKILL.md',
      'node_modules/@ai-pier/plugin-git/dist/index.js',
      'node_modules/@ai-pier/plugin-git/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-git/web/entry.js',
      'node_modules/@ai-pier/plugin-git/SKILL.md',
      'node_modules/@ai-pier/plugin-screen/dist/index.js',
      'node_modules/@ai-pier/plugin-screen/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-screen/web/entry.js',
      'node_modules/@ai-pier/plugin-screen/SKILL.md',
      'node_modules/@ai-pier/plugin-cron/dist/index.js',
      'node_modules/@ai-pier/plugin-cron/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-cron/web/entry.js',
      'node_modules/@ai-pier/plugin-cron/skills/pier-cron/SKILL.md',
      'node_modules/@ai-pier/plugin-notify/dist/index.js',
      'node_modules/@ai-pier/plugin-notify/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-notify/web/entry.js',
      'node_modules/@ai-pier/plugin-notify/SKILL.md',
      'node_modules/@ai-pier/plugin-sync/dist/index.js',
      'node_modules/@ai-pier/plugin-sync/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-sync/web/entry.js',
      'node_modules/@ai-pier/plugin-sync/SKILL.md',
      'node_modules/@ai-pier/plugin-succession/dist/index.js',
      'node_modules/@ai-pier/plugin-succession/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-succession/web/entry.js',
      'node_modules/@ai-pier/plugin-succession/skills/pier-succession/SKILL.md',
      'node_modules/@ai-pier/plugin-world/dist/index.js',
      'node_modules/@ai-pier/plugin-world/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-world/web/entry.js',
      'node_modules/@ai-pier/plugin-world/skills/pier-world/SKILL.md',
      'node_modules/@ai-pier/plugin-eval/dist/index.js',
      'node_modules/@ai-pier/plugin-eval/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-eval/web/entry.js',
      'node_modules/@ai-pier/plugin-eval/skills/pier-eval/SKILL.md',
      'node_modules/@ai-pier/plugin-briefing/dist/index.js',
      'node_modules/@ai-pier/plugin-briefing/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-briefing/web/entry.js',
      'node_modules/@ai-pier/plugin-briefing/SKILL.md',
      'node_modules/@ai-pier/plugin-captain/dist/index.js',
      'node_modules/@ai-pier/plugin-captain/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-captain/web/entry.js',
      'node_modules/@ai-pier/plugin-captain/SKILL.md',
      'node_modules/@ai-pier/plugin-standby/dist/index.js',
      'node_modules/@ai-pier/plugin-standby/dist/index.d.ts',
      'node_modules/@ai-pier/plugin-standby/web/entry.js',
      'node_modules/@ai-pier/plugin-standby/SKILL.md',
      ...officialPluginIds.flatMap((id) => [
        'node_modules/@ai-pier/cli/plugins/' + id + '/dist/index.js',
        'node_modules/@ai-pier/cli/plugins/' + id + '/web/entry.js',
      ]),
    ]) {
      assert.equal(existsSync(join(directory, rel)), true, `missing packed asset: ${rel}`);
    }
    const [reactBundle, vueBundle, matterUiBundle] = await Promise.all([
      readFile(join(directory, 'node_modules/@ai-pier/react/index.js'), 'utf8'),
      readFile(join(directory, 'node_modules/@ai-pier/vue/index.js'), 'utf8'),
      readFile(join(directory, 'node_modules/@ai-pier/plugin-matters/dist/ui/index.js'), 'utf8'),
    ]);
    for (const sym of [
      'PierPluginHost',
      'usePierPluginHost',
      'PierPluginSlot',
      'PierPluginSidePaneTab',
      'PierPluginWorkspaceView',
      'PierToolsMenu',
      'PierSessionSidebar',
      'PierSidePane',
      'PierAttentionList',
      'PierDevicesPanel',
      'PierDirectoryPicker',
      'PierNewSessionDialog',
      'PierShareDialog',
      'PierForkDialog',
    ]) {
      assert.match(reactBundle, new RegExp(`\\b${sym}\\b`), `@ai-pier/react missing ${sym}`);
      assert.match(vueBundle, new RegExp(`\\b${sym}\\b`), `@ai-pier/vue missing ${sym}`);
    }
    assert.match(
      matterUiBundle,
      /\bPierMatterPanel\b/,
      '@ai-pier/plugin-matters/ui missing PierMatterPanel',
    );
    assert.doesNotMatch(
      reactBundle,
      /\bPierMatterPanel\b/,
      '@ai-pier/react must never bundle PierMatterPanel',
    );
    assert.doesNotMatch(
      vueBundle,
      /\bPierMatterPanel\b/,
      '@ai-pier/vue must never bundle PierMatterPanel',
    );
    for (const framework of ['react', 'vue']) {
      for (const file of ['primitives.css', 'styles.css']) {
        const css = await readFile(
          join(directory, 'node_modules/@ai-pier', framework, file),
          'utf8',
        );
        assert.match(css, /\.pier-session-sidebar\b/);
        assert.match(css, /\.pier-rename-dialog\b/);
      }
    }
    const bin = join(directory, 'node_modules/.bin/pier');
    await writeFile(
      join(directory, 'consumer.mts'),
      `
    import { text } from 'node:stream/consumers';
    import { openLocalPier } from '@ai-pier/sdk/local';
    import { createSharedEventStream, type PierClient, type SharedEventStream } from '@ai-pier/sdk';
    import { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
    import { createPierWebPluginHost } from '@ai-pier/sdk/plugins';
    import {
      pierHtmlRuntime as sdkVitePlugin,
      pierHtmlRuntimePlugin as sdkVitePluginAlias,
      createPierProxyConfig,
      resolveHtmlRuntimeAssetsUrl,
    } from '@ai-pier/sdk/vite';
    import { runtimeProtocolVersion, type RuntimeExtension } from '@ai-pier/core/runtime';
    import {
      createHubStorage,
      createPierHub,
      createPierNode,
      createPostgresHubStorage,
      createSqliteHubStorage,
      createWebhookHubPolicy,
      normalizeWebhookForwardHeaders,
      type HubAuthPolicy,
      type PierHubStorage,
      type PostgresStorageOptions,
      type SqlExecutor,
    } from '@ai-pier/hub';
    import type {
      PierPluginHostProps as ReactHostProps,
      PierSidePaneProps as ReactPaneProps,
      PierToolsMenuProps as ReactToolsProps,
      PierSessionSidebar as ReactSidebar,
      PierSessionSidebarProps as ReactSidebarProps,
      PierSessionSidebarClient as ReactSidebarClient,
      PierAttentionList as ReactAttentionList,
      PierDevicesPanel as ReactDevicesPanel,
      PierDirectoryPicker as ReactDirectoryPicker,
      PierForkDialog as ReactForkDialog,
      PierNewSessionDialog as ReactNewSessionDialog,
      PierShareDialog as ReactShareDialog,
      PierAttentionListProps as ReactAttentionListProps,
      PierDevicesPanelProps as ReactDevicesPanelProps,
      PierForkDialogProps as ReactForkDialogProps,
      PierForkMode as ReactForkMode,
      PierNewSessionDialogProps as ReactNewSessionDialogProps,
      PierSessionEmbedProps as ReactEmbedProps,
      PierSessionPickerProps as ReactPickerProps,
      PierShareDialogProps as ReactShareDialogProps,
      PierTheme as ReactPierTheme,
    } from '@ai-pier/react';
    import { pierHtmlRuntime as reactVitePlugin } from '@ai-pier/react/vite';
    import type {
      PierPluginHostProps as VueHostProps,
      PierSidePaneProps as VuePaneProps,
      PierToolsMenuProps as VueToolsProps,
      PierSessionSidebar as VueSidebar,
      PierSessionSidebarProps as VueSidebarProps,
      PierSessionSidebarClient as VueSidebarClient,
      PierSessionSidebarSlots as VueSidebarSlots,
      PierAttentionList as VueAttentionList,
      PierDevicesPanel as VueDevicesPanel,
      PierDirectoryPicker as VueDirectoryPicker,
      PierForkDialog as VueForkDialog,
      PierNewSessionDialog as VueNewSessionDialog,
      PierShareDialog as VueShareDialog,
      MessageFlowProps as VueMessageFlowProps,
      PierAttentionListProps as VueAttentionListProps,
      PierDevicesPanelProps as VueDevicesPanelProps,
      PierForkDialogProps as VueForkDialogProps,
      PierForkMode as VueForkMode,
      PierNewSessionDialogProps as VueNewSessionDialogProps,
      PierSessionEmbedProps as VueEmbedProps,
      PierSessionPickerProps as VuePickerProps,
      PierShareDialogProps as VueShareDialogProps,
      PierTheme as VuePierTheme,
    } from '@ai-pier/vue';
    import { pierHtmlRuntime as vueVitePlugin } from '@ai-pier/vue/vite';
    import { type PierPlugin } from '@ai-pier/core/plugin';
    import { createMattersPlugin, MattersClient } from '@ai-pier/plugin-matters';
    import type { PierMatterPanel, PierMatterPanelProps } from '@ai-pier/plugin-matters/ui';
    import { createTerminalPlugin } from '@ai-pier/plugin-terminal';
    import { createPreviewPlugin } from '@ai-pier/plugin-preview';
    import { createUsagePlugin } from '@ai-pier/plugin-usage';
    import { createFilesPlugin } from '@ai-pier/plugin-files';
    import { createGitPlugin } from '@ai-pier/plugin-git';
    import { createScreenPlugin } from '@ai-pier/plugin-screen';
    import { createCronPlugin } from '@ai-pier/plugin-cron';
    import { createNotifyPlugin } from '@ai-pier/plugin-notify';
    import { createSyncPlugin } from '@ai-pier/plugin-sync';
    import { createSuccessionPlugin, SuccessionClient } from '@ai-pier/plugin-succession';
    import { createWorldPlugin, WorldClient } from '@ai-pier/plugin-world';
    import { createEvalPlugin, EvalClient } from '@ai-pier/plugin-eval';
    import { createCaptainPlugin } from '@ai-pier/plugin-captain';
    import { createBriefingPlugin, BriefingClient } from '@ai-pier/plugin-briefing';
    import { createStandbyPlugin, StandbyClient } from '@ai-pier/plugin-standby';
    import { QueryClient } from '@tanstack/query-core';
    const _hubFactory: typeof createPierHub = createPierHub;
    const _nodeFactory: typeof createPierNode = createPierNode;
    const _sqliteStorageFactory: typeof createSqliteHubStorage = createSqliteHubStorage;
    const _pgStorageFactory: typeof createPostgresHubStorage = createPostgresHubStorage;
    const _hubStorageFactory: typeof createHubStorage = createHubStorage;
    const _pgOptsCheck: PostgresStorageOptions = {
      stateDir: './state',
      connectionString: 'postgres://user@localhost:5432/pier',
      password: async () => 'ephemeral-iam-token',
      schema: 'pier_hub',
      ssl: 'require',
    };
    const _storageTypeCheck: PierHubStorage | undefined = undefined;
    const _executorTypeCheck: SqlExecutor | undefined = undefined;
    void [_sqliteStorageFactory, _pgStorageFactory, _hubStorageFactory, _pgOptsCheck, _storageTypeCheck, _executorTypeCheck];
    const _webhookPolicy: typeof createWebhookHubPolicy = createWebhookHubPolicy;
    const _policyCheck: HubAuthPolicy = { allowedOrigins: ['https://app.example.com'] };
    const client: PierClient = openLocalPier();
    const plugins: PierPlugin[] = [
      createMattersPlugin(),
      createTerminalPlugin(),
      createPreviewPlugin(),
      createUsagePlugin(),
      createFilesPlugin(),
      createGitPlugin(),
      createScreenPlugin(),
      createCronPlugin(),
      createNotifyPlugin(),
      createSyncPlugin(),
      createSuccessionPlugin(),
      createWorldPlugin(),
      createEvalPlugin(),
      createBriefingPlugin(),
      createCaptainPlugin(),
      createStandbyPlugin(),
    ];
    const pluginOptions: Parameters<typeof createPierHub>[0] = { stateDir: './state', plugins };
    void [pluginOptions, new MattersClient(client), new SuccessionClient(client), new WorldClient(client), new EvalClient(client), new BriefingClient(client), new StandbyClient(client)];
    // Structural compatibility: PierClient from @ai-pier/sdk passes directly to React & Vue embed props.
    const webHost = createPierWebPluginHost(client, { autoStart: false });
    const _hostProps: ReactHostProps & VueHostProps = { host: webHost };
    const _paneProps: ReactPaneProps & VuePaneProps = { host: webHost, pluginTabs: webHost.sidePaneTabs };
    const _toolsProps: ReactToolsProps & VueToolsProps = { host: webHost, sessionId: 'test' };
    const sharedClient: ReactSidebarClient & VueSidebarClient = client;
    const sidebarProps: VueSidebarProps = {
      host: webHost, client:sharedClient, eventStream:createSharedEventStream(client),
      locale:'zh',theme:'dark',sessions:[], selectedSessionId:'test',
      onSelectSession(id){void id;},
      onNewSession(seed){void seed?.pluginData;},
      onRenameSession(id,title){void [id,title];},
    };
    const reactSidebar:ReactSidebarProps = { ...sidebarProps,
      headerExtra:'Header',footerExtra:'Footer',renderSessionExtra:session=>session.id };
    const vueSlots:VueSidebarSlots = {
      'session-extra':({session})=>session.id, 'header-extra':()=>'Header', 'footer-extra':()=>'Footer',
    };
    void [reactSidebar,vueSlots];
    const _reactEmbedCheck: ReactEmbedProps = {
      client,
      sessionId: 'test',
      enableMentions: true,
      enableImages: true,
      enableReplyControls: true,
      locale: 'zh',
      onOpenMention: () => {},
    };
    const _reactPickerCheck: ReactPickerProps = { client };
    const _reactAttentionCheck: ReactAttentionListProps = {
      client,
      locale: 'en',
      onSelectSession: () => {},
    };
    const _reactDevicesCheck: ReactDevicesPanelProps = { client, locale: 'zh' };
    const _reactNewSessionCheck: ReactNewSessionDialogProps = { client, inline: true };
    const _reactShareCheck: ReactShareDialogProps = { client, sessionId: 'test', inline: true };
    const _reactForkMode: ReactForkMode = 'read-only';
    const _reactTheme: ReactPierTheme = 'dark';
    const _reactForkCheck: ReactForkDialogProps = {
      client,
      sessionId: 'test',
      inline: true,
      theme: _reactTheme,
      defaultForkMode: _reactForkMode,
      readOnlyOnly: true,
    };
    const _vueFlowCheck: VueMessageFlowProps = {
      sessionId: 'test',
      messages: [],
      onOpenMention: () => {},
    };
    const _vueEmbedCheck: VueEmbedProps = {
      client,
      sessionId: 'test',
      enableMentions: true,
      enableImages: true,
      enableReplyControls: true,
      locale: 'en',
      onOpenMention: () => {},
    };
    const _vuePickerCheck: VuePickerProps = { client };
    const _vueAttentionCheck: VueAttentionListProps = { client, onSelectSession: () => {} };
    const _vueDevicesCheck: VueDevicesPanelProps = { client };
    const _vueNewSessionCheck: VueNewSessionDialogProps = { client };
    const _vueShareCheck: VueShareDialogProps = { client, sessionId: 'test' };
    const _vueForkMode: VueForkMode = 'read-only';
    const _vueTheme: VuePierTheme = 'dark';
    const _vueForkCheck: VueForkDialogProps = {
      client,
      sessionId: 'test',
      theme: _vueTheme,
      defaultForkMode: _vueForkMode,
    };
    const _matterPanelCheck: PierMatterPanelProps = { client, locale: 'zh' };
    type _ExportedComponentsCheck = [
      typeof ReactSidebar,
      typeof VueSidebar,
      typeof ReactAttentionList,
      typeof ReactDevicesPanel,
      typeof ReactDirectoryPicker,
      typeof ReactNewSessionDialog,
      typeof ReactShareDialog,
      typeof ReactForkDialog,
      typeof VueAttentionList,
      typeof VueDevicesPanel,
      typeof VueDirectoryPicker,
      typeof VueNewSessionDialog,
      typeof VueShareDialog,
      typeof VueForkDialog,
      typeof PierMatterPanel,
    ];
    const _exportTypeGuard: _ExportedComponentsCheck | undefined = undefined;
    const _sharedStream: SharedEventStream = createSharedEventStream(client);
    const _vitePlugins = [
      sdkVitePlugin({ proxy: { target: 'http://127.0.0.1:4477', prefix: '/pier-hub' } }),
      sdkVitePluginAlias(),
      reactVitePlugin(),
      vueVitePlugin({ outDir: 'assets/pier-html' }),
      createPierProxyConfig('http://127.0.0.1:4477'),
      resolveHtmlRuntimeAssetsUrl({ base: '/console/', outDir: 'pier-html' }),
    ];
    const _forwardHeaders = normalizeWebhookForwardHeaders(['X-Lane']);
    void [
      _hubFactory,
      _nodeFactory,
      _webhookPolicy,
      _policyCheck,
      _reactEmbedCheck,
      _reactPickerCheck,
      _reactAttentionCheck,
      _reactDevicesCheck,
      _reactNewSessionCheck,
      _reactShareCheck,
      _reactForkCheck,
      _vueFlowCheck,
      _vueEmbedCheck,
      _vuePickerCheck,
      _vueAttentionCheck,
      _vueDevicesCheck,
      _vueNewSessionCheck,
      _vueShareCheck,
      _vueForkCheck,
      _matterPanelCheck,
      _exportTypeGuard,
      _sharedStream,
      _vitePlugins,
      _forwardHeaders,
    ];
    createPierLifecycle(client, new QueryClient(), { scope: 'consumer' });
    const version: RuntimeExtension['protocolVersion'] = runtimeProtocolVersion;
    if (version !== 1) throw new Error('Unexpected contract version');
    const action = process.argv[2];
    const result = action === 'register'
      ? await client.registerDevice((await text(process.stdin)).trim())
      : action === 'invite'
        ? await client.deviceInvitation(process.argv[3])
        : action === 'plugins'
          ? await client.requestJson(
              '/api/plugin-management' + (process.argv[3] ? '/matters/' + process.argv[3] : ''),
              process.argv[3] ? { method: 'POST' } : {},
            )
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

    const standalonePlugins = [
      {
        id: 'usage',
        packageName: '@ai-pier/plugin-usage',
        artifact: `ai-pier-plugin-usage-${version}.tgz`,
        manifest: 'plugins/usage/package.json',
        source:
          "import type * as Plugin from '@ai-pier/plugin-usage';\nexport type PluginModule = typeof Plugin;\n",
      },
      {
        id: 'matters',
        packageName: '@ai-pier/plugin-matters',
        artifact: `ai-pier-plugin-matters-${version}.tgz`,
        manifest: 'plugins/matters/package.json',
        source:
          "import type * as Plugin from '@ai-pier/plugin-matters';\nexport type PluginModule = typeof Plugin;\n",
      },
    ];
    for (const plugin of standalonePlugins) {
      const standalone = join(directory, `standalone-${plugin.id}`);
      await mkdir(standalone);
      await writeFile(
        join(standalone, 'package.json'),
        '{"name":"pier-standalone-plugin-consumer","private":true,"type":"module"}\n',
      );
      await exec(
        'npm',
        ['install', '--no-audit', '--no-fund', join(root, 'dist/packages', plugin.artifact)],
        process.env,
        '',
        standalone,
      );
      const installedManifest = JSON.parse(
        await readFile(
          join(standalone, 'node_modules', plugin.packageName, 'package.json'),
          'utf8',
        ),
      ) as { dependencies?: Record<string, string> };
      const sourceManifest = JSON.parse(await readFile(join(root, plugin.manifest), 'utf8')) as {
        dependencies: Record<string, string>;
      };
      assert.equal(
        installedManifest.dependencies?.zod,
        sourceManifest.dependencies.zod,
        `${plugin.packageName} must declare the zod version required by its bundled declarations`,
      );
      assert.equal(
        existsSync(join(standalone, 'node_modules/zod/package.json')),
        true,
        `${plugin.packageName} standalone install must resolve zod`,
      );
      await writeFile(join(standalone, 'consumer.mts'), plugin.source);
      await exec(
        process.execPath,
        [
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
        ],
        process.env,
        '',
        standalone,
      );
    }

    async function profile(name: string) {
      const base = join(directory, name);
      const stateDir = join(base, 'state');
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
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith('PIER_')),
        ),
        ...profiles,
        HOME: base,
        PIER_PORT: String(addr.port),
        PIER_STATE_DIR: stateDir,
        PIER_PROJECTS: JSON.stringify([base]),
        PIER_LOG_LEVEL: 'warn',
      };
      // This test exercises installed device tooling without launching the host's native Codex.
      env.PIER_CODEX_ENDPOINT = 'unix://' + join(base, 'inactive-codex.sock');
      return { env, stateDir, url: `http://127.0.0.1:${addr.port}` };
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
    assert.match(await exec(bin, ['--help'], center.env), /start.*启动工作区/);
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

    const plugins = async (action?: 'install' | 'remove') =>
      JSON.parse(await consumer(node.env, action ? ['plugins', action] : ['plugins']));
    const available = await plugins();
    assert.equal(available.canSelfRestart, false);
    for (const filename of ['daemon.pid', 'daemon-owner.json']) {
      assert.equal(existsSync(join(node.stateDir, filename)), false, filename);
    }
    assert.deepEqual(
      available.plugins.map((p: { id: string }) => p.id),
      officialPluginIds,
    );
    assert.ok((await plugins('install')).restartRequired);
    // The consumer also installed @ai-pier/plugin-matters. Ensure the CLI used its own bundle.
    const registration = JSON.parse(await exec(bin, ['plugin', 'list'], node.env)).entries[0];
    assert.ok(registration.module.endsWith(join('@ai-pier/cli/plugins/matters/dist/index.js')));
    remote.child.kill('SIGINT');
    assert.equal((await remote.closed)[0], 0);
    await until(async () => (await workspace()).devices[0]?.online === false);
    const restarted = await start(node.env, false);
    await until(async () => (await workspace()).devices[0]?.online === true);
    assert.equal((await workspace()).devices[0].id, deviceId);

    const active = (await plugins()).plugins.filter((p: { active: boolean }) => p.active);
    assert.deepEqual(
      active.map((p: { id: string }) => p.id),
      ['matters'],
    );
    assert.ok((await plugins('remove')).restartRequired);
    restarted.child.kill('SIGINT');
    assert.equal((await restarted.closed)[0], 0);
    const restored = await start(node.env, false);
    assert.deepEqual(await plugins(), available);
    restored.child.kill('SIGINT');
    assert.equal((await restored.closed)[0], 0);

    async function connect(...args: string[]) {
      const result = JSON.parse(await exec(bin, ['connect', ...args], node.env)) as {
        daemon: { pid: number };
      };
      return result.daemon.pid;
    }
    try {
      const first = await connect();
      const managed = { ...available, canSelfRestart: true };
      assert.deepEqual(await plugins(), managed);
      assert.notEqual(await connect('--restart'), first);
      assert.deepEqual(await plugins(), managed);
    } finally {
      await exec(bin, ['disconnect', '--stop'], node.env);
    }
  },
);
