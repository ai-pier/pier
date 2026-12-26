import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { PierHostViewTarget, PierWebPluginHost } from '../../../packages/core/src/plugin.ts';
import {
  createPierWebPluginHost,
  type PierWebPluginClient,
} from '../../../packages/sdk/src/web-plugin-host.ts';

const here = dirname(fileURLToPath(import.meta.url));

function makeStubWebClient(): PierWebPluginClient {
  const client: PierWebPluginClient = {
    baseUrl: 'http://127.0.0.1:4477',
    plugins: async () => [],
    requestJson: async <T>() => ({}) as T,
    readArtifact: async () => ({
      kind: 'text',
      mimeType: 'text/plain',
      path: 'README.md',
      name: 'README.md',
      size: 0,
      content: '',
      truncated: false,
    }),
    withBaseUrl: () => client,
  };
  return client;
}

test('createPierWebPluginHost wires openPlugins() and openView() through explicit actions and workspace view fallback', async () => {
  const explicitEvents: string[] = [];
  let capturedHost: PierWebPluginHost | undefined;

  const hostWithActions = createPierWebPluginHost(makeStubWebClient(), {
    autoStart: false,
    actions: {
      openPlugins: () => explicitEvents.push('openPlugins'),
      openView: (view: PierHostViewTarget) => explicitEvents.push(`openView:${view}`),
    },
    builtinPlugins: [
      {
        id: 'nav-probe',
        register(host) {
          capturedHost = host;
        },
      },
    ],
  });
  await hostWithActions.start();
  assert.ok(capturedHost?.openPlugins);
  assert.ok(capturedHost?.openView);
  capturedHost.openPlugins!();
  capturedHost.openView!('sessions');
  capturedHost.openView!('plugins');
  capturedHost.openView!('settings');
  assert.deepEqual(explicitEvents, [
    'openPlugins',
    'openView:sessions',
    'openView:plugins',
    'openView:settings',
  ]);
  hostWithActions.dispose();

  // Fallback to openWorkspaceView when explicit openPlugins/openView callbacks are omitted
  const fallbackViews: string[] = [];
  let fallbackHost: PierWebPluginHost | undefined;
  const hostWithFallback = createPierWebPluginHost(makeStubWebClient(), {
    autoStart: false,
    actions: {
      openWorkspaceView: (viewId) => fallbackViews.push(viewId),
    },
    builtinPlugins: [
      {
        id: 'nav-fallback',
        register(host) {
          fallbackHost = host;
        },
      },
    ],
  });
  await hostWithFallback.start();
  fallbackHost!.openPlugins!();
  fallbackHost!.openView!('sessions');
  fallbackHost!.openView!('plugins');
  fallbackHost!.openView!('settings');
  assert.deepEqual(fallbackViews, ['plugins', 'console', 'plugins', 'settings']);
  hostWithFallback.dispose();
});

test('apps/web PluginWorkspaceViewOutlet and PluginProvider wire openPlugins and openView to host view navigation', () => {
  const outletSource = readFileSync(
    resolve(here, '../src/workspace/PluginWorkspaceViewOutlet.tsx'),
    'utf8',
  );
  assert.match(
    outletSource,
    /const openPlugins = useCallback\(\(\) => actionsRef\.current\.onNavigateView\('plugins'\)/,
  );
  assert.match(
    outletSource,
    /const openView = useCallback\([\s\S]*actionsRef\.current\.onNavigateView\(target === 'sessions' \? 'console' : target\)/,
  );
  assert.match(outletSource, /\bopenPlugins,\s*\n\s*openView,/);

  const hostSource = readFileSync(resolve(here, '../src/plugin-host.ts'), 'utf8');
  assert.match(hostSource, /openPlugins:\s*\(\)\s*=>\s*actions\.openWorkspaceView\('plugins'\)/);
  assert.match(
    hostSource,
    /openView:\s*\(target\)\s*=>\s*actions\.openWorkspaceView\(target === 'sessions' \? 'console' : target\)/,
  );
});
