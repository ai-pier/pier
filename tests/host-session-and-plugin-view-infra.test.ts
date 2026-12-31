import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatMentionEnvelope,
  formatPeerMessageEnvelope,
  parsePromptEnvelopes,
  stripCaptainEnvelope,
  stripQueuedMessagePreview,
} from '../packages/core/src/index.ts';
import type {
  HostSessionMountHandle,
  HostSessionMountOptions,
  HostSessionTranscriptScrollMetrics,
  PierWebPluginHost,
} from '../packages/core/src/plugin.ts';
import {
  createPierWebPluginHost,
  type PierWebPluginClient,
} from '../packages/sdk/src/web-plugin-host.ts';
import {
  EMPTY_PLUGIN_VIEW_LRU,
  PLUGIN_VIEW_LRU_CAPACITY,
  touchPluginViewLru,
} from '../apps/web/src/workspace/plugin-view-lru.ts';
import { createHostSessionPortalRegistry } from '../apps/web/src/workspace/host-session-portal-registry.ts';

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

test('touchPluginViewLru preserves stable slot order, keeps hidden views alive, and evicts LRU beyond capacity 3', () => {
  assert.equal(PLUGIN_VIEW_LRU_CAPACITY, 3);
  const available = new Set(['a:main', 'b:main', 'c:main', 'd:main']);

  let state = touchPluginViewLru(EMPTY_PLUGIN_VIEW_LRU, 'a:main', available);
  assert.deepEqual(state.slots, ['a:main']);
  assert.deepEqual(state.recency, ['a:main']);

  // Repeated touch on the same active view keeps exact object identity.
  assert.equal(touchPluginViewLru(state, 'a:main', available), state);

  state = touchPluginViewLru(state, 'b:main', available);
  state = touchPluginViewLru(state, 'c:main', available);
  assert.deepEqual(state.slots, ['a:main', 'b:main', 'c:main']);
  assert.deepEqual(state.recency, ['a:main', 'b:main', 'c:main']);

  // Switching back to a:main promotes recency WITHOUT reordering DOM slots.
  state = touchPluginViewLru(state, 'a:main', available);
  assert.deepEqual(state.slots, ['a:main', 'b:main', 'c:main']);
  assert.deepEqual(state.recency, ['b:main', 'c:main', 'a:main']);

  // Navigating to Console (activeKey = undefined) keeps all 3 views cached.
  const whileInConsole = touchPluginViewLru(state, undefined, available);
  assert.equal(whileInConsole, state);
  assert.deepEqual(whileInConsole.slots, ['a:main', 'b:main', 'c:main']);

  // Visiting a 4th view evicts b:main (LRU) while keeping c:main and a:main in place.
  state = touchPluginViewLru(whileInConsole, 'd:main', available);
  assert.deepEqual(state.slots, ['a:main', 'c:main', 'd:main']);
  assert.deepEqual(state.recency, ['c:main', 'a:main', 'd:main']);

  // Unregistering c:main prunes it cleanly.
  const reduced = new Set(['a:main', 'd:main']);
  state = touchPluginViewLru(state, 'd:main', reduced);
  assert.deepEqual(state.slots, ['a:main', 'd:main']);
  assert.deepEqual(state.recency, ['a:main', 'd:main']);
});

test('PierWebPluginHost exposes viewVisible, deduplicated onViewVisibilityChange, and scoped mountHostSession', async () => {
  const client = makeStubWebClient();
  let alphaHost!: PierWebPluginHost;
  let betaHost!: PierWebPluginHost;
  const alphaEvents: boolean[] = [];
  const betaEvents: boolean[] = [];

  const mountCalls: Array<{ sessionId: string; pluginId?: string }> = [];
  const updates: Array<Partial<Omit<HostSessionMountOptions, 'container'>>> = [];
  const scrollBehaviors: Array<'auto' | 'smooth' | undefined> = [];
  const scrollListeners = new Set<(metrics: HostSessionTranscriptScrollMetrics) => void>();
  let focusCalls = 0;
  let disposeCalls = 0;

  const runtime = createPierWebPluginHost(client, {
    autoStart: false,
    initialView: 'alpha:main',
    actions: {
      mountHostSession(options, ctx): HostSessionMountHandle {
        mountCalls.push({ sessionId: options.sessionId, pluginId: ctx?.pluginId });
        return {
          update(next) {
            updates.push(next);
          },
          scrollToBottom(behavior) {
            scrollBehaviors.push(behavior);
          },
          onTranscriptScroll(listener) {
            scrollListeners.add(listener);
            return () => scrollListeners.delete(listener);
          },
          focusComposer() {
            focusCalls += 1;
          },
          dispose() {
            disposeCalls += 1;
            scrollListeners.clear();
          },
        };
      },
    },
    builtinPlugins: [
      {
        id: 'alpha',
        register(host) {
          alphaHost = host;
          host.onViewVisibilityChange?.((visible) => alphaEvents.push(visible));
          host.registerWorkspaceView({ id: 'main', title: 'Alpha', mount() {} });
        },
      },
      {
        id: 'beta',
        register(host) {
          betaHost = host;
          host.onViewVisibilityChange?.((visible) => betaEvents.push(visible));
          host.registerWorkspaceView({ id: 'panel', title: 'Beta', mount() {} });
        },
      },
    ],
  });

  await runtime.start();

  // alpha registered while initialView === 'alpha:main' -> transitioned false -> true.
  assert.equal(alphaHost.viewVisible, true);
  assert.equal(betaHost.viewVisible, false);
  assert.deepEqual(alphaEvents, [true]);
  assert.deepEqual(betaEvents, []);

  // Duplicate setActiveView is a no-op.
  runtime.setActiveView('alpha:main');
  assert.deepEqual(alphaEvents, [true]);

  // Switch to console -> alpha hides.
  runtime.setActiveView('console');
  assert.equal(alphaHost.viewVisible, false);
  assert.equal(betaHost.viewVisible, false);
  assert.deepEqual(alphaEvents, [true, false]);

  // Switch to beta by short id -> beta becomes visible.
  runtime.setActiveView('panel');
  assert.equal(alphaHost.viewVisible, false);
  assert.equal(betaHost.viewVisible, true);
  assert.deepEqual(betaEvents, [true]);

  // Switch back to alpha.
  runtime.setActiveView('alpha:main');
  assert.equal(alphaHost.viewVisible, true);
  assert.equal(betaHost.viewVisible, false);
  assert.deepEqual(alphaEvents, [true, false, true]);
  assert.deepEqual(betaEvents, [true, false]);

  // Scoped mountHostSession lifecycle.
  assert.equal(typeof alphaHost.mountHostSession, 'function');
  const fakeContainer = {} as HTMLElement;
  const handle = alphaHost.mountHostSession!({
    sessionId: 'codex.abc.s1',
    container: fakeContainer,
    composerPlaceholder: 'Route reply…',
  });
  assert.deepEqual(mountCalls, [{ sessionId: 'codex.abc.s1', pluginId: 'alpha' }]);

  const receivedScroll: HostSessionTranscriptScrollMetrics[] = [];
  const offScroll = handle.onTranscriptScroll((m) => receivedScroll.push(m));
  for (const listener of scrollListeners) {
    listener({ scrollTop: 120, scrollHeight: 800, clientHeight: 400, distanceFromBottom: 280 });
  }
  assert.deepEqual(receivedScroll, [
    { scrollTop: 120, scrollHeight: 800, clientHeight: 400, distanceFromBottom: 280 },
  ]);
  offScroll();

  handle.update({ composerPlaceholder: 'Updated…' });
  handle.scrollToBottom('smooth');
  handle.focusComposer();
  assert.deepEqual(updates, [{ composerPlaceholder: 'Updated…' }]);
  assert.deepEqual(scrollBehaviors, ['smooth']);
  assert.equal(focusCalls, 1);

  // Disposing runtime auto-disposes owned host-session mounts once.
  runtime.dispose();
  assert.equal(disposeCalls, 1);

  // Post-dispose handle calls safely no-op and never re-dispose.
  handle.update({ composerPlaceholder: 'Ignored' });
  handle.scrollToBottom('auto');
  handle.focusComposer();
  handle.dispose();
  assert.equal(disposeCalls, 1);
  assert.equal(updates.length, 1);

  // Minimal host without mountHostSession exposes undefined for safe feature detection.
  let minimalHost!: PierWebPluginHost;
  const minimal = createPierWebPluginHost(client, {
    autoStart: false,
    builtinPlugins: [
      {
        id: 'minimal',
        register(host) {
          minimalHost = host;
        },
      },
    ],
  });
  await minimal.start();
  assert.equal(minimalHost.mountHostSession, undefined);
  assert.equal(minimalHost.viewVisible, false);
  minimal.dispose();
});

test('createHostSessionPortalRegistry supports partial updates, explicit clears, scroll listeners, and idempotent dispose', () => {
  const registry = createHostSessionPortalRegistry();
  let notifications = 0;
  const unsubscribe = registry.subscribe(() => {
    notifications += 1;
  });

  const container = { querySelector: () => null } as unknown as HTMLElement;
  const dockA = {} as HTMLElement;
  const dockB = {} as HTMLElement;
  const beforeSend = () => ({ handled: true });

  const handle = registry.mount(
    {
      sessionId: 'sess-1',
      container,
      aboveComposerContainer: dockA,
      composerPlaceholder: 'Direct reply',
      onBeforeSend: beforeSend,
    },
    { pluginId: 'demo' },
  );

  assert.equal(notifications, 1);
  assert.equal(registry.getSnapshot().length, 1);
  assert.equal(registry.getSnapshot()[0]?.sessionId, 'sess-1');
  assert.equal(registry.getSnapshot()[0]?.aboveComposerContainer, dockA);
  assert.equal(registry.getSnapshot()[0]?.onBeforeSend, beforeSend);

  // Partial update preserves unspecified fields.
  handle.update({ sessionId: 'sess-2' });
  assert.equal(registry.getSnapshot()[0]?.sessionId, 'sess-2');
  assert.equal(registry.getSnapshot()[0]?.aboveComposerContainer, dockA);
  assert.equal(registry.getSnapshot()[0]?.composerPlaceholder, 'Direct reply');
  assert.equal(registry.getSnapshot()[0]?.onBeforeSend, beforeSend);

  // Explicit undefined/null clears the specified fields.
  handle.update({
    aboveComposerContainer: dockB,
    composerPlaceholder: undefined,
    onBeforeSend: undefined,
  });
  assert.equal(registry.getSnapshot()[0]?.aboveComposerContainer, dockB);
  assert.equal(registry.getSnapshot()[0]?.composerPlaceholder, undefined);
  assert.equal(registry.getSnapshot()[0]?.onBeforeSend, undefined);

  // Dispose removes entry and is idempotent.
  const countBeforeDispose = notifications;
  handle.dispose();
  assert.equal(registry.getSnapshot().length, 0);
  assert.equal(notifications, countBeforeDispose + 1);
  handle.dispose();
  assert.equal(notifications, countBeforeDispose + 1);
  unsubscribe();
});

test('<pier-captain> static instruction envelopes are stripped cleanly across core parsers and host bubble transform', async () => {
  const firstTurn =
    '请就绪，等待我的后续指令。\n\n<pier-captain>\n你是船长，负责理解用户需求并将独立任务交给对应事项主控。\n</pier-captain>';

  assert.deepEqual(stripCaptainEnvelope(firstTurn), {
    text: '请就绪，等待我的后续指令。',
    stripped: true,
  });

  // Unrelated text stays untouched (including trailing spaces).
  assert.deepEqual(stripCaptainEnvelope('普通消息   '), {
    text: '普通消息   ',
    stripped: false,
  });

  // Leading attributed envelope + peer header + trailing mentions all parse cleanly.
  const withMention = formatMentionEnvelope(
    '<pier-captain version="2">\nStatic rules\n</pier-captain>\n\n帮我看下 @Worker',
    [{ sessionId: 'codex.0123456789abcdef01234567.w1', title: 'Worker', hasSummary: false }],
  );
  const withPeer = formatPeerMessageEnvelope(withMention, {
    fromSessionId: 'codex.0123456789abcdef01234567.lead',
    fromTitle: 'Lead',
    replyMode: 'caller-waits',
  });
  const parsed = parsePromptEnvelopes(withPeer);
  assert.equal(parsed.text, '帮我看下 @Worker');
  assert.equal(parsed.peer?.fromTitle, 'Lead');
  assert.equal(parsed.mentions.length, 1);
  assert.equal(parsed.mentions[0]?.sessionId, 'codex.0123456789abcdef01234567.w1');
  assert.equal(parsed.captainEnvelopeStripped, true);

  // Queue preview also strips attributed/leading captain envelopes.
  assert.equal(
    stripQueuedMessagePreview('<pier-captain mode="init">\nrules\n</pier-captain>\n\n跟进部署状态')
      .text,
    '跟进部署状态',
  );

  // Host bubble transform strips <pier-captain> even when no Captain plugin is registered,
  // and avoids duplicate Captain pills when a plugin transformer already handled it.
  const client = makeStubWebClient();
  const bareHost = createPierWebPluginHost(client, { autoStart: false });
  await bareHost.start();
  const bareResult = bareHost.transform(firstTurn);
  assert.equal(bareResult.text, '请就绪，等待我的后续指令。');
  assert.deepEqual(bareResult.pills, [{ label: 'Captain', tone: 'muted' }]);
  bareHost.dispose();

  const withPluginHost = createPierWebPluginHost(client, {
    autoStart: false,
    builtinPlugins: [
      {
        id: 'captain-stub',
        register(host) {
          host.registerBubbleTransformer((raw) => ({
            text: stripCaptainEnvelope(raw).text,
            pills: stripCaptainEnvelope(raw).stripped
              ? [{ label: 'Captain', tone: 'muted' }]
              : undefined,
          }));
        },
      },
    ],
  });
  await withPluginHost.start();
  const pluginResult = withPluginHost.transform(firstTurn);
  assert.equal(pluginResult.text, '请就绪，等待我的后续指令。');
  assert.deepEqual(pluginResult.pills, [{ label: 'Captain', tone: 'muted' }]);
  withPluginHost.dispose();
});
