import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { pickPierSelectOption, readPierSelectValue } from './helpers/pier-select.ts';
import {
  PierError,
  type Activity,
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
  type PendingQuestion,
  type PermissionMode,
  type QuestionResponse,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
  type TurnDelivery,
} from '../packages/core/src/index.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import {
  buildQuestionAnswers,
  compactReplySettings,
  findActiveMentionQuery,
  formatPermissionLabel,
  insertMentionIntoText,
  isElevatedPermissionMode,
  isQuestionStepReady,
  rankMentionCandidates,
  requiresPermissionConfirmation,
  resolveTurnDelivery,
  validateComposerImages,
} from '../packages/react/src/composer/headless.ts';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC';

test('headless composer helpers handle @mention detection, ranking, image limits, and elevated permission guards', () => {
  assert.deepEqual(findActiveMentionQuery('hello @rev', 10), {
    start: 6,
    end: 10,
    query: 'rev',
  });
  assert.equal(findActiveMentionQuery('user@example.com', 16), null);
  assert.equal(findActiveMentionQuery('@done ', 6), null);

  const inserted = insertMentionIntoText(
    'please check @rev',
    { start: 13, end: 17, query: 'rev' },
    17,
    'Review Thread',
  );
  assert.equal(inserted.nextText, 'please check @Review Thread ');
  assert.equal(inserted.nextCaret, inserted.nextText.length);

  const ranked = rankMentionCandidates(
    [
      {
        id: 's1',
        nativeId: 's1',
        agent: 'codex',
        title: 'Current Session',
        cwd: '/repo/app',
        updatedAt: '2026-01-01T00:00:00Z',
        activity: { state: 'idle' },
      },
      {
        id: 's2',
        nativeId: 's2',
        agent: 'claude',
        title: 'Backend Reviewer',
        cwd: '/repo/app',
        updatedAt: '2026-01-02T00:00:00Z',
        activity: { state: 'running' },
      },
      {
        id: 's3',
        nativeId: 's3',
        agent: 'codex',
        title: 'Unrelated Note',
        cwd: '/other',
        updatedAt: '2026-01-03T00:00:00Z',
        activity: { state: 'idle' },
      },
    ],
    {
      query: 'back',
      excludeSessionId: 's1',
      currentCwd: '/repo/app',
    },
  );
  assert.deepEqual(
    ranked.map((s) => s.id),
    ['s2'],
  );

  // Image validation enforces supported MIME and count limits.
  assert.throws(
    () =>
      validateComposerImages(
        [],
        [{ type: 'text/plain', size: 100, name: 'note.txt' } as unknown as File],
      ),
    /PNG|JPEG/,
  );
  assert.throws(
    () =>
      validateComposerImages(
        [{ size: 10 }, { size: 10 }, { size: 10 }, { size: 10 }],
        [{ type: 'image/png', size: 100, name: 'extra.png' } as unknown as File],
      ),
    /4/,
  );

  const askMode: PermissionMode = { id: 'ask-user', label: 'Ask Approval', description: 'Ask' };
  const fullMode: PermissionMode = {
    id: 'full-access',
    label: 'Full Access',
    description: 'No confirmation',
    requiresConfirmation: true,
  };
  assert.equal(isElevatedPermissionMode(askMode), false);
  assert.equal(isElevatedPermissionMode(fullMode), true);
  assert.equal(requiresPermissionConfirmation(fullMode, 'ask-user'), true);
  assert.equal(requiresPermissionConfirmation(fullMode, 'full-access'), false);
  assert.equal(requiresPermissionConfirmation(askMode, 'ask-user'), false);

  assert.equal(compactReplySettings({}), undefined);
  assert.deepEqual(
    compactReplySettings({ model: 'gpt-5', effort: '', permissionMode: 'ask-user' }),
    { model: 'gpt-5', permissionMode: 'ask-user' },
  );

  // read-only permission mode labels (zh / en)
  const readOnlyMode: PermissionMode = {
    id: 'read-only',
    label: '只读',
    description: '仅读取文件与上下文，禁止写入或执行修改',
  };
  assert.equal(formatPermissionLabel(undefined, 'read-only', 'zh'), '只读');
  assert.equal(formatPermissionLabel(undefined, 'read-only', 'en'), 'Read-only');
  assert.equal(formatPermissionLabel(readOnlyMode, 'read-only', 'zh'), '只读');
  assert.equal(formatPermissionLabel(readOnlyMode, 'read-only', 'en'), 'Read-only');

  // In-flight delivery resolution
  assert.deepEqual(resolveTurnDelivery({ steerableTurnId: 't1', queueableTurnId: 't1' }, 'steer'), {
    mode: 'steer',
    turnId: 't1',
  });
  assert.deepEqual(resolveTurnDelivery({ steerableTurnId: 't1', queueableTurnId: 't1' }, 'queue'), {
    mode: 'queue',
    turnId: 't1',
  });
  assert.deepEqual(resolveTurnDelivery({ steerableTurnId: 't1' }, 'queue'), {
    mode: 'steer',
    turnId: 't1',
  });
  assert.deepEqual(resolveTurnDelivery({ queueableTurnId: 't2' }, 'steer'), {
    mode: 'queue',
    turnId: 't2',
  });
  assert.equal(resolveTurnDelivery({}, 'steer'), undefined);

  // Question answer assembly & step readiness
  const sampleQuestions: PendingQuestion['questions'] = [
    {
      id: 'scope',
      title: 'Which packages?',
      options: [
        { label: 'React', value: 'react' },
        { label: 'Vue', value: 'vue' },
      ],
      multiple: true,
      allowCustom: true,
      customId: 'scope_note',
    },
    {
      id: 'notes',
      title: 'Any extra notes?',
      allowCustom: true,
      required: false,
    },
  ];
  assert.equal(
    isQuestionStepReady(
      sampleQuestions,
      [
        { selected: [], text: '' },
        { selected: [], text: '' },
      ],
      0,
    ),
    false,
  );
  assert.equal(
    isQuestionStepReady(
      sampleQuestions,
      [
        { selected: ['react'], text: '' },
        { selected: [], text: '' },
      ],
      0,
    ),
    true,
  );
  assert.equal(
    isQuestionStepReady(
      sampleQuestions,
      [
        { selected: [], text: '' },
        { selected: [], text: '' },
      ],
      1,
    ),
    false,
  );
  assert.equal(
    isQuestionStepReady(
      sampleQuestions,
      [
        { selected: ['react'], text: '' },
        { selected: [], text: '' },
      ],
      1,
    ),
    true,
  );
  assert.deepEqual(
    {
      ...buildQuestionAnswers(sampleQuestions, [
        { selected: ['react', 'vue'], text: 'keep lightweight' },
        { selected: [], text: 'ship in next' },
      ]),
    },
    {
      scope: ['react', 'vue'],
      scope_note: ['keep lightweight'],
      notes: ['ship in next'],
    },
  );
});

function createInteractiveAdapter(cwd: string) {
  const mainId = randomUUID();
  const peerId = randomUUID();
  const failedId = randomUUID();
  const approvalId = randomUUID();

  const modelsCatalog: ReplyModels = {
    current: { model: 'gpt-5.2', effort: 'medium' },
    controls: { model: true, effort: true },
    models: [
      {
        id: 'gpt-5.2',
        name: 'GPT-5.2',
        defaultEffort: 'medium',
        efforts: [
          { id: 'low', description: 'Fast' },
          { id: 'medium', description: 'Balanced' },
          { id: 'high', description: 'Deep' },
        ],
      },
      {
        id: 'gpt-5.2-pro',
        name: 'GPT-5.2 Pro',
        defaultEffort: 'high',
        efforts: [
          { id: 'medium', description: 'Balanced' },
          { id: 'high', description: 'Deep' },
        ],
      },
    ],
  };

  const permissions: PermissionMode[] = [
    { id: 'ask-user', label: '请求批准', description: '执行前询问确认', isDefault: true },
    { id: 'auto-review', label: '自动模式', description: '常规改动自动放行' },
    {
      id: 'full-access',
      label: '完全访问',
      description: '无需逐项审批直接执行操作',
      requiresConfirmation: true,
    },
  ];

  const now = new Date().toISOString();
  const sessions = new Map<
    string,
    {
      session: NativeSession;
      messages: Message[];
      replySelection?: ReplySettings;
    }
  >();

  sessions.set(mainId, {
    session: {
      nativeId: mainId,
      cwd,
      title: 'Primary Workspace Thread',
      updatedAt: now,
      activity: { state: 'idle' },
    },
    messages: [
      { id: 'm1', turnId: 't1', role: 'user', text: 'Summarize the SDK roadmap.' },
      { id: 'm2', turnId: 't1', role: 'assistant', text: 'Ready for progressive composer tests.' },
    ],
    replySelection: { model: 'gpt-5.2', effort: 'medium', permissionMode: 'ask-user' },
  });

  sessions.set(peerId, {
    session: {
      nativeId: peerId,
      cwd,
      title: 'Design Token Review',
      updatedAt: now,
      activity: { state: 'idle' },
    },
    messages: [{ id: 'p1', turnId: 't1', role: 'user', text: 'Audit dark mode tokens.' }],
  });

  sessions.set(approvalId, {
    session: {
      nativeId: approvalId,
      cwd,
      title: 'Deploy Script Approval',
      updatedAt: now,
      activity: { state: 'waiting-approval', since: now },
    },
    messages: [{ id: 'a1', turnId: 't1', role: 'user', text: 'Run release script.' }],
  });

  sessions.set(failedId, {
    session: {
      nativeId: failedId,
      cwd,
      title: 'Flaky Lint Run',
      updatedAt: now,
      activity: { state: 'failed', since: now },
    },
    messages: [{ id: 'f1', turnId: 't1', role: 'user', text: 'Run lint checks.' }],
  });

  let emitChange: ((change: NativeChange) => void) | undefined;
  const sends: Array<{
    nativeId: string;
    text: string;
    images?: readonly ReplyImage[];
    settings?: ReplySettings;
  }> = [];
  const created: Array<{ cwd: string; text: string; settings?: ReplySettings }> = [];
  const forked: Array<{ sourceId: string; text?: string; settings?: ReplySettings }> = [];

  const adapter: Adapter = {
    agent: 'codex',
    supportsImageInput: true,
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses', 'openai-chat'],
    list: async () => [...sessions.values()].map((entry) => ({ ...entry.session })),
    lookup: async (id) => {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      return { ...entry.session };
    },
    read: async (id) => {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      return {
        session: { ...entry.session },
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
        replySelection: entry.replySelection,
        messages: [...entry.messages],
      };
    },
    replyModels: async () => modelsCatalog,
    createModels: async () => modelsCatalog,
    permissionModes: async () => permissions,
    send: async (id, text, images, settings) => {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      sends.push({ nativeId: id, text, images, settings });
      const turnId = 't-' + (sends.length + 1);
      entry.messages.push({ id: 'u-' + sends.length, turnId, role: 'user', text });
      entry.messages.push({
        id: 'a-' + sends.length,
        turnId,
        role: 'assistant',
        text: 'Ack: ' + text.split('\n')[0],
      });
      if (settings) entry.replySelection = { ...entry.replySelection, ...settings };
      entry.session.updatedAt = new Date().toISOString();
      emitChange?.({
        nativeId: id,
        scope: 'messages',
        transition: { type: 'turn.completed', turnId },
      });
      return { nativeId: id, turnId };
    },
    create: async (dir, text, _images, settings) => {
      created.push({ cwd: dir, text, settings });
      const id = randomUUID();
      const ts = new Date().toISOString();
      sessions.set(id, {
        session: {
          nativeId: id,
          cwd: dir,
          title: text.slice(0, 40),
          updatedAt: ts,
          activity: { state: 'idle' } satisfies Activity,
        },
        messages: [
          { id: 'c1', turnId: 't1', role: 'user', text },
          { id: 'c2', turnId: 't1', role: 'assistant', text: 'Created successfully.' },
        ],
        replySelection: settings,
      });
      emitChange?.({ nativeId: id, scope: 'session' });
      return { nativeId: id, turnId: 't1' };
    },
    fork: async (sourceId, opts) => {
      if (!sessions.has(sourceId)) throw new PierError('session_not_found', '会话不存在。', 404);
      forked.push({ sourceId, text: opts.text, settings: opts.settings });
      const id = randomUUID();
      const ts = new Date().toISOString();
      sessions.set(id, {
        session: {
          nativeId: id,
          cwd,
          title: 'Forked Session',
          updatedAt: ts,
          activity: { state: 'idle' },
        },
        messages: [{ id: 'fk1', turnId: 't1', role: 'user', text: opts.text || 'Forked' }],
        replySelection: opts.settings,
      });
      emitChange?.({ nativeId: id, scope: 'session' });
      return { nativeId: id, turnId: 't1' };
    },
    observe: async (listener) => {
      emitChange = listener;
      return () => {
        emitChange = undefined;
      };
    },
  };

  return { adapter, mainId, peerId, approvalId, failedId, sends, created, forked };
}

test(
  'React and Vue SDK primitives plus @ai-pier/plugin-matters/ui work end-to-end against a real Pier Hub',
  { timeout: 90_000 },
  async (t) => {
    const workRoot = await mkdtemp(join(tmpdir(), 'pier-primitives-e2e-'));
    const hubDir = join(workRoot, 'hub');
    const projectDir = join(workRoot, 'demo-project');
    const subDir = join(projectDir, 'packages');
    await Promise.all([mkdir(hubDir, { mode: 0o700 }), mkdir(subDir, { recursive: true })]);
    await writeFile(join(workRoot, 'sample.png'), Buffer.from(TINY_PNG_BASE64, 'base64'));
    t.after(() => rm(workRoot, { recursive: true, force: true }));

    const mock = createInteractiveAdapter(projectDir);
    const files = new Map<string, Uint8Array>();
    let cfgJson = '{}';
    const renderHtml = (entry: string) =>
      `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/${entry}.css"></head>` +
      `<body><div id="app"></div><script>window.__PIER_CFG__=${cfgJson};</script><script type="module" src="/${entry}.js"></script></body></html>`;

    const hostServer = createServer((req, res) => {
      const url = req.url ?? '/';
      if (url === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      }
      if (url === '/react') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(renderHtml('react-host'));
        return;
      }
      if (url === '/vue') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(renderHtml('vue-host'));
        return;
      }
      const asset = files.get(url);
      if (!asset) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader(
        'Content-Type',
        url.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
      );
      res.end(asset);
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      hostServer.once('error', rejectListen);
      hostServer.listen(0, '127.0.0.1', resolveListen);
    });
    t.after(async () => {
      hostServer.closeAllConnections();
      await new Promise<void>((resolveClose) => hostServer.close(() => resolveClose()));
    });
    const addr = hostServer.address();
    assert.ok(addr && typeof addr === 'object');
    const hostOrigin = `http://127.0.0.1:${addr.port}`;

    const hub = await createPierHub({
      stateDir: hubDir,
      name: 'primitives-test-hub',
      bindings: [{ adapter: mock.adapter, source: projectDir }],
      plugins: [createMattersPlugin()],
      policy: { allowedOrigins: [hostOrigin] },
    });
    t.after(() => hub.close());

    const hubUrl = await hub.listen({ host: '127.0.0.1', port: 0 });
    const api = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });

    // Seed a proxy provider for ForkDialog testing.
    await api.upsertProvider({
      id: 'gateway-alpha',
      label: 'Gateway Alpha',
      wireApi: 'openai-responses',
      baseUrl: 'https://gateway.example.invalid/v1',
      defaultModel: 'alpha-1',
      models: ['alpha-1', 'alpha-2'],
    });

    const catalog = await api.list();
    const mainSession = catalog.sessions.find((s) => s.nativeId === mock.mainId)!;
    const peerSession = catalog.sessions.find((s) => s.nativeId === mock.peerId)!;
    const failedSession = catalog.sessions.find((s) => s.nativeId === mock.failedId)!;
    assert.ok(mainSession && peerSession && failedSession);

    // Seed Matters data including shared memory & a needs-human delegation (surfaced in /api/attention).
    const mattersApi = new MattersClient(api);
    const rootMatter = await mattersApi.createMatter({
      title: 'SDK Primitives Initiative',
      summary: 'End-to-end verification of React, Vue, and Matters UI primitives.',
    });
    await mattersApi.assignSessionMatter(rootMatter.id, {
      sessionId: mainSession.id,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await mattersApi.assignSessionMatter(rootMatter.id, {
      sessionId: peerSession.id,
      role: 'member',
      contextMode: 'collaborate',
    });
    await mattersApi.upsertMatterMemory(rootMatter.id, {
      key: 'design-tokens',
      title: 'Unified Pier Design Tokens',
      content: 'Always use --pier-* CSS custom properties with light/dark parity.',
    });
    const delegation = await mattersApi.createDelegation({
      matterId: rootMatter.id,
      supervisorSessionId: mainSession.id,
      childSessionId: peerSession.id,
      goal: 'Verify dark mode contrast across all dialogs',
    });
    await mattersApi.escalateDelegation(delegation.id, {
      reason: 'Confirm contrast threshold before merge',
      options: ['Keep monochrome accent', 'Use blue accent'],
      toHuman: true,
    });

    // Build real React 19 and Vue 3 harness bundles against workspace packages.
    const repoRoot = resolve('.');
    const reactAppSrc = `
      import { createElement, useMemo, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { PierClient, createSharedEventStream } from '@ai-pier/sdk';
      import {
        PierSessionEmbed,
        PierAttentionList,
        PierDevicesPanel,
        PierNewSessionDialog,
        PierShareDialog,
        PierForkDialog,
      } from '@ai-pier/react';
      import '@ai-pier/react/styles.css';
      import { PierMatterPanel } from '@ai-pier/plugin-matters/ui';
      import '@ai-pier/plugin-matters/ui.css';

      const cfg = window.__PIER_CFG__;
      function App() {
        const client = useMemo(() => new PierClient({ baseUrl: cfg.hubUrl, token: cfg.token }), []);
        const stream = useMemo(() => createSharedEventStream(client), [client]);
        const [lastEvent, setLastEvent] = useState('');
        const [enableImages, setEnableImages] = useState(true);
        return createElement('div', { style: { display: 'grid', gap: '16px', padding: '16px', maxWidth: '960px' } },
          createElement('output', { 'data-testid': 'event-log' }, lastEvent),
          createElement('button', { 'data-testid': 'toggle-images', onClick: () => setEnableImages(!enableImages) }, 'Toggle images'),
          createElement(PierSessionEmbed, {
            client,
            eventStream: stream,
            sessionId: cfg.mainSessionId,
            enableMentions: true,
            enableImages,
            enableReplyControls: true,
            onOpenMention: (m) => setLastEvent('mention:' + m.sessionId),
            onSent: (r) => setLastEvent('sent:' + (r.turnId || r.nativeId)),
          }),
          createElement(PierAttentionList, {
            client,
            eventStream: stream,
            onSelectSession: (id, item) => setLastEvent('attention:' + id + ':' + item.reason),
            onDismiss: (item) => setLastEvent('dismissed:' + item.id),
          }),
          createElement(PierDevicesPanel, {
            client,
            eventStream: stream,
            defaultOrigin: 'https://hub.example.test',
            onPairCodeCreated: (res) => setLastEvent('pair:' + res.code),
          }),
          createElement(PierNewSessionDialog, {
            client,
            inline: true,
            initialCwd: cfg.projectDir,
            onCreated: (r) => setLastEvent('created:' + r.sessionId),
          }),
          createElement(PierShareDialog, {
            client,
            inline: true,
            sessionId: cfg.mainSessionId,
            sessionTitle: 'Primary Workspace Thread',
            shareOrigin: cfg.hubUrl,
            onShareCreated: (s) => setLastEvent('share:' + s.id),
            onGrantIssued: (g) => setLastEvent('grant:' + g.grantId),
          }),
          createElement(PierForkDialog, {
            client,
            inline: true,
            sessionId: cfg.mainSessionId,
            onForked: (r) => setLastEvent('forked:' + r.sessionId),
          }),
          createElement(PierMatterPanel, {
            client,
            sessionId: cfg.mainSessionId,
            onSelectSession: (id) => setLastEvent('matter-session:' + id),
            onMatterCreated: (m) => setLastEvent('matter-created:' + m.title),
          }),
        );
      }
      createRoot(document.getElementById('app')).render(createElement(App));
    `;

    const vueAppSrc = `
      import { createApp, defineComponent, h, ref } from 'vue';
      import { PierClient, createSharedEventStream } from '@ai-pier/sdk';
      import {
        PierSessionEmbed,
        PierAttentionList,
        PierDevicesPanel,
        PierNewSessionDialog,
        PierShareDialog,
        PierForkDialog,
      } from '@ai-pier/vue';
      import '@ai-pier/vue/styles.css';

      const cfg = window.__PIER_CFG__;
      const client = new PierClient({ baseUrl: cfg.hubUrl, token: cfg.token });
      const stream = createSharedEventStream(client);

      const VueApp = defineComponent({
        setup() {
          const log = ref('');
          return () => h('div', { style: { display: 'grid', gap: '16px', padding: '16px', maxWidth: '960px' } }, [
            h('output', { 'data-testid': 'vue-event-log' }, log.value),
            h(PierSessionEmbed, {
              client,
              eventStream: stream,
              sessionId: cfg.mainSessionId,
              enableMentions: true,
              enableImages: true,
              enableReplyControls: true,
              locale: 'en',
              onSent: (r) => { log.value = 'vue-sent:' + (r.turnId || r.nativeId); },
              onOpenMention: (m) => { log.value = 'vue-mention:' + m.sessionId; },
            }),
            h(PierAttentionList, {
              client,
              eventStream: stream,
              locale: 'en',
              onSelectSession: (id, item) => { log.value = 'vue-attention:' + id + ':' + item.reason; },
            }),
            h(PierDevicesPanel, { client, eventStream: stream, defaultOrigin: 'https://hub.example.test', locale: 'en' }),
            h(PierNewSessionDialog, { client, inline: true, initialCwd: cfg.projectDir, locale: 'en' }),
            h(PierShareDialog, { client, inline: true, sessionId: cfg.mainSessionId, locale: 'en' }),
            h(PierForkDialog, { client, inline: true, sessionId: cfg.mainSessionId, locale: 'en' }),
          ]);
        },
      });
      createApp(VueApp).mount('#app');
    `;

    const workspaceAlias = {
      '@ai-pier/sdk': join(repoRoot, 'packages/sdk/src/index.ts'),
      '@ai-pier/react': join(repoRoot, 'packages/react/src/index.ts'),
      '@ai-pier/react/styles.css': join(repoRoot, 'packages/react/src/flow.css'),
      '@ai-pier/vue': join(repoRoot, 'packages/vue/src/index.ts'),
      '@ai-pier/vue/styles.css': join(repoRoot, 'packages/vue/styles.css'),
      '@ai-pier/plugin-matters/ui': join(repoRoot, 'plugins/matters/src/ui/index.ts'),
      '@ai-pier/plugin-matters/ui.css': join(repoRoot, 'plugins/matters/src/ui/matter-panel.css'),
    };
    const [reactBundle, vueBundle] = await Promise.all([
      build({
        stdin: {
          contents: reactAppSrc,
          sourcefile: 'react-host.ts',
          resolveDir: join(repoRoot, 'apps/web'),
          loader: 'ts',
        },
        alias: workspaceAlias,
        outdir: 'react-out',
        entryNames: 'react-host',
        bundle: true,
        format: 'esm',
        jsx: 'automatic',
        define: { 'process.env.NODE_ENV': '"production"' },
        write: false,
      }),
      build({
        stdin: {
          contents: vueAppSrc,
          sourcefile: 'vue-host.ts',
          resolveDir: join(repoRoot, 'packages/vue'),
          loader: 'ts',
        },
        alias: workspaceAlias,
        outdir: 'vue-out',
        entryNames: 'vue-host',
        bundle: true,
        format: 'esm',
        jsx: 'automatic',
        define: {
          'process.env.NODE_ENV': '"production"',
          __VUE_OPTIONS_API__: 'true',
          __VUE_PROD_DEVTOOLS__: 'false',
          __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
        },
        write: false,
      }),
    ]);

    for (const f of [...reactBundle.outputFiles, ...vueBundle.outputFiles]) {
      files.set('/' + basename(f.path), f.contents);
    }

    cfgJson = JSON.stringify({
      hubUrl,
      token: hub.masterToken,
      mainSessionId: mainSession.id,
      projectDir,
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());

    // === 1. React 19 full E2E verification ===
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    page.setDefaultTimeout(12_000);
    const reactErrors: string[] = [];
    page.on('pageerror', (err) => reactErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') reactErrors.push(msg.text());
    });

    await page.goto(hostOrigin + '/react');
    const log = page.getByTestId('event-log');

    // 1a. PierSessionEmbed progressive composer: @mention + image + model + guarded elevated permission + send
    const embed = page.locator('[data-pier-embed="session"]');
    await embed.getByText('Ready for progressive composer tests.').waitFor();
    const input = embed.getByTestId('pier-embed-input');
    await input.click();
    await input.fill('Check @Design');
    const mentionPopover = embed.getByTestId('pier-embed-mention-popover');
    await mentionPopover.waitFor();
    await input.press('Enter');
    await embed.getByTestId('pier-embed-mention-chips').getByText('Design Token Review').waitFor();
    await embed
      .getByTestId('pier-embed-mention-chips')
      .locator('.pier-mention-chip-btn')
      .first()
      .click();
    await assert.doesNotReject(() =>
      log.filter({ hasText: 'mention:' + peerSession.id }).waitFor(),
    );

    // Attach PNG images via file input and verify click-to-zoom lightbox + independent remove
    await embed.getByTestId('pier-embed-image-input').setInputFiles(join(workRoot, 'sample.png'));
    await embed.getByTestId('pier-embed-image-input').setInputFiles({
      name: 'extra.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    });
    const imageStrip = embed.getByTestId('pier-embed-image-strip');
    await imageStrip.getByText('sample.png').waitFor();
    await imageStrip.getByText('extra.png').waitFor();
    await imageStrip.getByRole('button', { name: '查看 sample.png' }).click();
    const embedLightbox = page.getByRole('dialog', { name: '图片预览' });
    await embedLightbox.waitFor();
    await embedLightbox.locator('.turn-image-bar').getByText('1 / 2').waitFor();
    await embedLightbox.getByRole('img', { name: 'sample.png' }).waitFor();
    await page.keyboard.press('ArrowRight');
    await embedLightbox.locator('.turn-image-bar').getByText('2 / 2').waitFor();
    await embedLightbox.getByRole('img', { name: 'extra.png' }).waitFor();
    await page.keyboard.press('Escape');
    await embedLightbox.waitFor({ state: 'detached' });
    // Removing extra.png must not open lightbox and leaves sample.png ready to send
    await imageStrip.getByRole('button', { name: '移除 extra.png' }).click();
    assert.equal(await embedLightbox.count(), 0);
    await imageStrip.getByText('extra.png').waitFor({ state: 'detached' });

    // Open Reply Controls, change model, attempt elevated permission -> cancel guard (must NOT escalate!) -> confirm guard
    await embed.getByTestId('pier-embed-controls-toggle').click();
    await pickPierSelectOption(page, embed.getByTestId('pier-embed-model-select'), 'gpt-5.2-pro');
    await pickPierSelectOption(
      page,
      embed.getByTestId('pier-embed-permission-select'),
      'full-access',
    );
    await embed.getByTestId('pier-permission-guard').waitFor();
    await embed.getByTestId('pier-permission-guard-cancel').click();
    await embed.getByTestId('pier-permission-guard').waitFor({ state: 'detached' });
    assert.equal(await readPierSelectValue(embed.getByTestId('pier-embed-permission-select')), '');

    // Confirm elevated permission explicitly
    await pickPierSelectOption(
      page,
      embed.getByTestId('pier-embed-permission-select'),
      'full-access',
    );
    await embed.getByTestId('pier-permission-guard-confirm').click();
    assert.equal(
      await readPierSelectValue(embed.getByTestId('pier-embed-permission-select')),
      'full-access',
    );

    await embed.getByTestId('pier-embed-send-btn').click();
    await log.filter({ hasText: 'sent:t-2' }).waitFor();
    assert.equal(mock.sends.length, 1);
    assert.match(mock.sends[0].text, /@Design Token Review/);
    assert.match(mock.sends[0].text, /<pier-mentions>/);
    assert.equal(mock.sends[0].images?.length, 1);
    assert.equal(mock.sends[0].images?.[0].mediaType, 'image/png');
    assert.equal(mock.sends[0].settings?.model, 'gpt-5.2-pro');
    assert.equal(mock.sends[0].settings?.permissionMode, 'full-access');

    await input.fill('text only');
    await embed.getByTestId('pier-embed-image-input').setInputFiles(join(workRoot, 'sample.png'));
    await imageStrip.waitFor();
    await page.getByTestId('toggle-images').click();
    await imageStrip.waitFor({ state: 'detached' });
    assert.equal(await input.inputValue(), 'text only');
    await embed.getByTestId('pier-embed-send-btn').click();
    await log.filter({ hasText: 'sent:t-3' }).waitFor();
    assert.equal(mock.sends[1].text, 'text only');
    assert.equal(mock.sends[1].images?.length ?? 0, 0);

    // 1b. PierAttentionList: shows waiting-approval, failed, AND plugin needs-human; click callback & dismiss failed
    const attention = page.locator('[data-pier-primitive="attention-list"]');
    await attention.getByText('Deploy Script Approval').waitFor();
    await attention.getByText('Flaky Lint Run').waitFor();
    await attention.getByText(/Verify dark mode contrast/).waitFor();
    await attention.getByText('Deploy Script Approval').click();
    await log.filter({ hasText: 'waiting-approval' }).waitFor();
    await attention.getByTestId('pier-attention-dismiss').click();
    await attention.getByText('Flaky Lint Run').waitFor({ state: 'detached' });

    // 1c. PierDevicesPanel: shows local device + runtimes + generates real pair code
    const devicesPanel = page.locator('[data-pier-primitive="devices-panel"]');
    await devicesPanel.getByText('primitives-test-hub').waitFor();
    await devicesPanel.getByTestId('pier-devices-pair-btn').click();
    await devicesPanel.getByTestId('pier-devices-pair-result').waitFor();
    await log.filter({ hasText: /^pair:/ }).waitFor();

    // 1d. PierNewSessionDialog: browse directory picker + create real session
    const newDialog = page.locator('[data-pier-primitive="new-session-dialog"]');
    await newDialog.getByTestId('pier-dir-toggle').click();
    await newDialog.getByTestId('pier-dir-browse').click();
    await newDialog.getByTestId('pier-dir-use-current').click();
    await newDialog.getByTestId('pier-new-session-prompt').fill('Build verification task');
    await newDialog.getByTestId('pier-new-session-submit').click();
    await log.filter({ hasText: /^created:/ }).waitFor();
    assert.equal(mock.created.length, 1);
    assert.equal(mock.created[0].text, 'Build verification task');

    // 1e. PierShareDialog: passworded share link + SessionGrant issuance & revocation
    const shareDialog = page.locator('[data-pier-primitive="share-dialog"]');
    await shareDialog.getByTestId('pier-share-random-btn').click();
    await shareDialog.getByTestId('pier-share-create-btn').click();
    await shareDialog.getByTestId('pier-share-created').waitFor();
    await log.filter({ hasText: /^share:/ }).waitFor();
    await shareDialog.getByTestId('pier-share-revoke').first().click();

    await shareDialog.getByTestId('pier-share-tab-grants').click();
    await shareDialog.getByTestId('pier-grant-subject-input').fill('ci-embed');
    await shareDialog.getByTestId('pier-grant-issue-btn').click();
    await shareDialog.getByTestId('pier-grant-issued').waitFor();
    await log.filter({ hasText: /^grant:/ }).waitFor();
    await shareDialog.getByTestId('pier-grant-revoke').first().click();

    // 1f. PierForkDialog: fork to proxy provider
    const forkDialog = page.locator('[data-pier-primitive="fork-dialog"]');
    await pickPierSelectOption(page, forkDialog.getByTestId('pier-fork-provider'), 'gateway-alpha');
    await forkDialog.getByTestId('pier-fork-prompt').fill('Continue on Gateway Alpha');
    await forkDialog.getByTestId('pier-fork-submit').click();
    await log.filter({ hasText: /^forked:/ }).waitFor();
    assert.equal(mock.forked.length, 1);
    assert.equal(mock.forked[0].settings?.provider, 'gateway-alpha');

    // 1g. PierMatterPanel (@ai-pier/plugin-matters/ui): delegations, memory upsert, quick-create matter
    const matterPanel = page.locator('[data-pier-matter-panel]');
    await matterPanel.getByText('Verify dark mode contrast across all dialogs').waitFor();
    await matterPanel.getByTestId('pier-matter-tab-memory').click();
    await matterPanel.getByText('Unified Pier Design Tokens').waitFor();
    await matterPanel.getByTestId('pier-matter-memory-add-toggle').click();
    await matterPanel.getByTestId('pier-matter-mem-key').fill('e2e-check');
    await matterPanel.getByTestId('pier-matter-mem-title').fill('E2E Verification Note');
    await matterPanel.getByTestId('pier-matter-mem-content').fill('All primitives verified.');
    await matterPanel.getByTestId('pier-matter-mem-submit').click();
    await matterPanel.getByText('E2E Verification Note').waitFor();

    await matterPanel.getByTestId('pier-matter-create-toggle').click();
    await matterPanel.getByTestId('pier-matter-title-input').fill('Release Follow-up');
    await matterPanel.getByTestId('pier-matter-create-submit').click();
    await log.filter({ hasText: 'matter-created:Release Follow-up' }).waitFor();

    // The embedded composer belongs to its host, even on a narrow touch screen.
    assert.equal(await input.evaluate((el) => getComputedStyle(el).fontSize), '13px');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addStyleTag({ content: '.dlg-embed { height: 400px; box-sizing: border-box; }' });
    await input.focus();
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Object.defineProperty(viewport, 'height', { value: 524 });
      viewport.dispatchEvent(new Event('resize'));
    });
    assert.equal(await input.evaluate((el) => getComputedStyle(el).fontSize), '16px');
    assert.equal(await embed.evaluate((el) => el.getBoundingClientRect().height), 400);

    assert.deepEqual(reactErrors, [], 'React page should have zero console/page errors');
    await page.close();

    // === 2. Vue 3 symmetric verification ===
    const vuePage = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    vuePage.setDefaultTimeout(12_000);
    const vueErrors: string[] = [];
    vuePage.on('pageerror', (err) => vueErrors.push(err.message));
    vuePage.on('console', (msg) => {
      if (msg.type() === 'error') vueErrors.push(msg.text());
    });

    await vuePage.goto(hostOrigin + '/vue');
    const vueLog = vuePage.getByTestId('vue-event-log');

    const vueEmbed = vuePage.locator('[data-pier-embed="session"]');
    await vueEmbed.getByText('Ready for progressive composer tests.').waitFor();
    const vueInput = vueEmbed.getByTestId('pier-embed-input');
    await vueInput.click();
    await vueInput.fill('Vue ping @Design');
    await vueEmbed.getByTestId('pier-embed-mention-popover').waitFor();
    await vueInput.press('Enter');
    await vueEmbed.getByTestId('pier-embed-send-btn').click();
    await vueLog.filter({ hasText: /^vue-sent:/ }).waitFor();

    const vueAttention = vuePage.locator('[data-pier-primitive="attention-list"]');
    await vueAttention.getByText('Deploy Script Approval').waitFor();
    await vueAttention.getByText('Deploy Script Approval').click();
    await vueLog.filter({ hasText: 'waiting-approval' }).waitFor();

    await vuePage
      .locator('[data-pier-primitive="devices-panel"]')
      .getByText('primitives-test-hub')
      .waitFor();
    await vuePage
      .locator('[data-pier-primitive="new-session-dialog"]')
      .getByText('New Session')
      .waitFor();
    await vuePage
      .locator('[data-pier-primitive="share-dialog"]')
      .getByText('Share Session')
      .waitFor();
    await vuePage
      .locator('[data-pier-primitive="fork-dialog"]')
      .getByText('Fork Session')
      .waitFor();

    assert.deepEqual(vueErrors, [], 'Vue page should have zero console/page errors');
    await vuePage.close();
  },
);

test(
  'React and Vue PierSessionEmbed forward onOpenFile and @open-file with full FileLinkRef',
  { timeout: 60_000 },
  async (t) => {
    const workRoot = await mkdtemp(join(tmpdir(), 'pier-embed-open-file-'));
    t.after(() => rm(workRoot, { recursive: true, force: true }));

    const repoRoot = resolve('.');
    const vueRequire = createRequire(join(repoRoot, 'packages/vue/package.json'));
    const { parse, compileScript } = vueRequire('vue/compiler-sfc');

    const mockClientSource = `
      export const mockClient = {
        async read(id) {
          return {
            session: {
              id,
              nativeId: id,
              agent: 'codex',
              cwd: '/workspace',
              title: 'Embed File Link Session',
              updatedAt: '2026-12-16T00:00:00Z',
              activity: { state: 'idle' },
            },
            access: { mode: 'read-only', reason: 'fixture' },
            acceptsImages: false,
            messages: [
              { id: 'u1', turnId: 't1', role: 'user', text: 'Inspect files.' },
              {
                id: 'a1',
                turnId: 't1',
                role: 'assistant',
                phase: 'final_answer',
                text:
                  'Check [report.ts](file:///workspace/src/report.ts#L12-L28), ' +
                  '[guide.md](file:///workspace/docs/guide.md#L5), and ' +
                  '[index.html](file:///workspace/public/index.html).',
              },
            ],
            turns: [{ id: 't1', status: 'completed' }],
          };
        },
        async readLive() {
          return { sessionId: '', version: { epoch: 'e', sequence: 0 }, messages: [] };
        },
        async readToolBody() {
          throw new Error('unused');
        },
        async approvals() {
          return [];
        },
        async decide() {},
        async interrupt() {},
        async send() {
          return { nativeId: 'x' };
        },
        subscribe() {
          return () => {};
        },
        async image() {
          throw new Error('unused');
        },
        async html() {
          throw new Error('unused');
        },
      };
    `;
    await writeFile(join(workRoot, 'mock-client.ts'), mockClientSource);

    const reactEntry = `
      import { createElement, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { PierSessionEmbed } from '@ai-pier/react';
      import '@ai-pier/react/styles.css';
      import { mockClient } from './mock-client.ts';

      function App() {
        const [events, setEvents] = useState([]);
        return createElement('div', { style: { display: 'grid', gap: '16px', padding: '16px' } },
          createElement('output', { 'data-testid': 'react-open-log' }, JSON.stringify(events)),
          createElement('section', { 'data-testid': 'react-embed-active' },
            createElement(PierSessionEmbed, {
              client: mockClient,
              sessionId: 'react-s1',
              mode: 'read-only',
              onOpenFile: (ref) => setEvents((prev) => [...prev, ref]),
            }),
          ),
          createElement('section', { 'data-testid': 'react-embed-inert' },
            createElement(PierSessionEmbed, {
              client: mockClient,
              sessionId: 'react-s2',
              mode: 'read-only',
            }),
          ),
        );
      }
      createRoot(document.getElementById('app')).render(createElement(App));
    `;

    const vueSfc = `<script setup lang="ts">
import { ref } from 'vue';
import { PierSessionEmbed, type FileLinkRef } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';
import { mockClient } from './mock-client.ts';

const propEvents = ref<FileLinkRef[]>([]);
const kebabPropEvents = ref<FileLinkRef[]>([]);
const emitEvents = ref<FileLinkRef[]>([]);
const dualEvents = ref<Array<{ source: string; ref: FileLinkRef }>>([]);

function onPropOpen(file: FileLinkRef) {
  propEvents.value = [...propEvents.value, file];
}
function onKebabPropOpen(file: FileLinkRef) {
  kebabPropEvents.value = [...kebabPropEvents.value, file];
}
function onEventOpen(file: FileLinkRef) {
  emitEvents.value = [...emitEvents.value, file];
}
function onDualProp(file: FileLinkRef) {
  dualEvents.value = [...dualEvents.value, { source: 'prop', ref: file }];
}
function onDualEvent(file: FileLinkRef) {
  dualEvents.value = [...dualEvents.value, { source: 'event', ref: file }];
}
</script>
<template>
  <div style="display:grid;gap:16px;padding:16px">
    <output data-testid="vue-prop-log">{{ JSON.stringify(propEvents) }}</output>
    <output data-testid="vue-kebab-prop-log">{{ JSON.stringify(kebabPropEvents) }}</output>
    <output data-testid="vue-emit-log">{{ JSON.stringify(emitEvents) }}</output>
    <output data-testid="vue-dual-log">{{ JSON.stringify(dualEvents) }}</output>

    <section data-testid="vue-embed-prop">
      <PierSessionEmbed :client="mockClient" session-id="vue-prop" mode="read-only" :onOpenFile="onPropOpen" />
    </section>
    <section data-testid="vue-embed-kebab-prop">
      <PierSessionEmbed :client="mockClient" session-id="vue-kebab" mode="read-only" :on-open-file="onKebabPropOpen" />
    </section>
    <section data-testid="vue-embed-emit">
      <PierSessionEmbed :client="mockClient" session-id="vue-emit" mode="read-only" @open-file="onEventOpen" />
    </section>
    <section data-testid="vue-embed-dual">
      <PierSessionEmbed
        :client="mockClient"
        session-id="vue-dual"
        mode="read-only"
        :onOpenFile="onDualProp"
        @open-file="onDualEvent"
      />
    </section>
    <section data-testid="vue-embed-inert">
      <PierSessionEmbed :client="mockClient" session-id="vue-inert" mode="read-only" />
    </section>
  </div>
</template>
`;
    await writeFile(join(workRoot, 'VueApp.vue'), vueSfc);

    const workspaceAlias = {
      '@ai-pier/react': join(repoRoot, 'packages/react/src/index.ts'),
      '@ai-pier/react/styles.css': join(repoRoot, 'packages/react/src/flow.css'),
      '@ai-pier/vue': join(repoRoot, 'packages/vue/src/index.ts'),
      '@ai-pier/vue/styles.css': join(repoRoot, 'packages/vue/styles.css'),
    };

    const [reactBundle, vueBundle] = await Promise.all([
      build({
        stdin: {
          contents: reactEntry,
          sourcefile: 'react-embed-open-file.ts',
          resolveDir: workRoot,
          loader: 'ts',
        },
        nodePaths: [join(repoRoot, 'apps/web/node_modules'), join(repoRoot, 'node_modules')],
        alias: workspaceAlias,
        outdir: 'react-out',
        entryNames: 'react-app',
        bundle: true,
        format: 'esm',
        jsx: 'automatic',
        define: { 'process.env.NODE_ENV': '"production"' },
        write: false,
      }),
      build({
        stdin: {
          contents: `import { createApp } from 'vue'; import VueApp from './VueApp.vue'; createApp(VueApp).mount('#app');`,
          sourcefile: 'vue-embed-open-file.ts',
          resolveDir: workRoot,
          loader: 'ts',
        },
        nodePaths: [join(repoRoot, 'packages/vue/node_modules'), join(repoRoot, 'node_modules')],
        alias: workspaceAlias,
        outdir: 'vue-out',
        entryNames: 'vue-app',
        bundle: true,
        format: 'esm',
        jsx: 'automatic',
        define: {
          'process.env.NODE_ENV': '"development"',
          __VUE_OPTIONS_API__: 'true',
          __VUE_PROD_DEVTOOLS__: 'false',
          __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
        },
        plugins: [
          {
            name: 'vue-sfc',
            setup(builder) {
              builder.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
                const { descriptor, errors } = parse(await readFile(path, 'utf8'), {
                  filename: path,
                });
                assert.deepEqual(errors, []);
                const script = compileScript(descriptor, {
                  id: 'embed-file',
                  inlineTemplate: true,
                });
                return { contents: script.content, loader: 'ts', resolveDir: dirname(path) };
              });
            },
          },
        ],
        write: false,
      }),
    ]);

    const assets = new Map<string, Uint8Array>();
    for (const file of [...reactBundle.outputFiles, ...vueBundle.outputFiles]) {
      assets.set('/' + basename(file.path), file.contents);
    }

    const renderPage = (entry: string) =>
      `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/${entry}.css"></head>` +
      `<body><div id="app"></div><script type="module" src="/${entry}.js"></script></body></html>`;

    const server = createServer((req, res) => {
      if (req.url === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      }
      if (req.url === '/react') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(renderPage('react-app'));
        return;
      }
      if (req.url === '/vue') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(renderPage('vue-app'));
        return;
      }
      const asset = assets.get(req.url ?? '');
      if (!asset) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader(
        'Content-Type',
        req.url?.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
      );
      res.end(asset);
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const origin = `http://127.0.0.1:${addr.port}`;

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());

    const expectedRange = {
      path: '/workspace/src/report.ts',
      name: 'report.ts',
      startLine: 12,
      endLine: 28,
      rawHref: 'file:///workspace/src/report.ts#L12-L28',
    };
    const expectedSingle = {
      path: '/workspace/docs/guide.md',
      name: 'guide.md',
      startLine: 5,
      rawHref: 'file:///workspace/docs/guide.md#L5',
    };
    const expectedPlain = {
      path: '/workspace/public/index.html',
      name: 'index.html',
      rawHref: 'file:///workspace/public/index.html',
    };

    // 1. Verify React <PierSessionEmbed onOpenFile={...} /> and inert mode
    const reactPage = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    reactPage.setDefaultTimeout(10_000);
    const reactErrors: string[] = [];
    reactPage.on('pageerror', (err) => reactErrors.push(err.message));
    reactPage.on('console', (msg) => {
      if (msg.type() === 'error') reactErrors.push(msg.text());
    });

    await reactPage.goto(`${origin}/react`);
    const reactActive = reactPage.getByTestId('react-embed-active');
    const reactInert = reactPage.getByTestId('react-embed-inert');
    await reactActive
      .getByTestId('file-link-chip')
      .filter({ hasText: 'report.ts:12-28' })
      .waitFor();
    await reactInert.getByText('Embed File Link Session').waitFor();
    assert.equal(await reactInert.getByTestId('file-link-chip').count(), 0);

    await reactActive.getByTestId('file-link-chip').filter({ hasText: 'report.ts:12-28' }).click();
    await reactActive.getByTestId('file-link-chip').filter({ hasText: 'guide.md:5' }).click();
    await reactActive.getByTestId('file-link-chip').filter({ hasText: 'index.html' }).click();

    const reactParsed = JSON.parse(
      (await reactPage.getByTestId('react-open-log').textContent()) || '[]',
    );
    assert.deepEqual(reactParsed, [expectedRange, expectedSingle, expectedPlain]);
    assert.deepEqual(reactErrors, []);
    await reactPage.close();

    // 2. Verify Vue SFC <PierSessionEmbed /> with :onOpenFile, :on-open-file, @open-file, combined, and inert mode
    const vuePage = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    vuePage.setDefaultTimeout(10_000);
    const vueIssues: string[] = [];
    vuePage.on('pageerror', (err) => vueIssues.push(err.message));
    vuePage.on('console', (msg) => {
      if (msg.type() === 'error' || msg.type() === 'warning') {
        if (msg.text().includes('[Vue warn]') || msg.type() === 'error') {
          vueIssues.push(msg.text());
        }
      }
    });

    await vuePage.goto(`${origin}/vue`);
    const vueProp = vuePage.getByTestId('vue-embed-prop');
    const vueKebab = vuePage.getByTestId('vue-embed-kebab-prop');
    const vueEmit = vuePage.getByTestId('vue-embed-emit');
    const vueDual = vuePage.getByTestId('vue-embed-dual');
    const vueInert = vuePage.getByTestId('vue-embed-inert');

    await vueProp.getByTestId('file-link-chip').filter({ hasText: 'report.ts:12-28' }).waitFor();
    await vueKebab.getByTestId('file-link-chip').filter({ hasText: 'guide.md:5' }).waitFor();
    await vueEmit.getByTestId('file-link-chip').filter({ hasText: 'report.ts:12-28' }).waitFor();
    await vueDual.getByTestId('file-link-chip').filter({ hasText: 'report.ts:12-28' }).waitFor();
    await vueInert.getByText('Embed File Link Session').waitFor();
    assert.equal(await vueInert.getByTestId('file-link-chip').count(), 0);

    await vueProp.getByTestId('file-link-chip').filter({ hasText: 'report.ts:12-28' }).click();
    await vueKebab.getByTestId('file-link-chip').filter({ hasText: 'guide.md:5' }).click();
    await vueEmit.getByTestId('file-link-chip').filter({ hasText: 'report.ts:12-28' }).click();
    await vueEmit.getByTestId('file-link-chip').filter({ hasText: 'index.html' }).click();
    await vueDual.getByTestId('file-link-chip').filter({ hasText: 'report.ts:12-28' }).click();

    assert.deepEqual(
      JSON.parse((await vuePage.getByTestId('vue-prop-log').textContent()) || '[]'),
      [expectedRange],
    );
    assert.deepEqual(
      JSON.parse((await vuePage.getByTestId('vue-kebab-prop-log').textContent()) || '[]'),
      [expectedSingle],
    );
    assert.deepEqual(
      JSON.parse((await vuePage.getByTestId('vue-emit-log').textContent()) || '[]'),
      [expectedRange, expectedPlain],
    );
    assert.deepEqual(
      JSON.parse((await vuePage.getByTestId('vue-dual-log').textContent()) || '[]'),
      [
        { source: 'prop', ref: expectedRange },
        { source: 'event', ref: expectedRange },
      ],
    );
    assert.deepEqual(vueIssues, [], 'Vue page should have zero console errors or Vue warnings');
    await vuePage.close();
  },
);

test(
  'React and Vue PierSessionEmbed progressive delivery controls (steer/queue), native question cards, and read-only permission labels work end-to-end',
  { timeout: 90_000 },
  async (t) => {
    const workRoot = await mkdtemp(join(tmpdir(), 'pier-embed-delivery-questions-'));
    const hubDir = join(workRoot, 'hub');
    const projectDir = join(workRoot, 'demo-project');
    await Promise.all([mkdir(hubDir, { mode: 0o700 }), mkdir(projectDir, { recursive: true })]);
    t.after(() => rm(workRoot, { recursive: true, force: true }));

    const reactNativeId = randomUUID();
    const vueNativeId = randomUUID();
    const blockingNativeId = randomUUID();
    const now = new Date().toISOString();

    const makeMultiQuestion = (key: string): PendingQuestion => ({
      key,
      turnId: 'turn-live',
      blocking: false,
      skip: 'decline',
      questions: [
        {
          id: 'targets',
          title: '选择本次交付目标',
          options: [
            {
              label: 'React SDK',
              value: 'react',
              description: '包含 PierSessionEmbed 与 PierQuestionCard',
            },
            { label: 'Vue 3 SDK', value: 'vue', description: '对称透传 props 与类型导出' },
          ],
          multiple: true,
          allowCustom: true,
          customId: 'targets_custom',
        },
        {
          id: 'verify',
          title: '补充验收说明',
          allowCustom: true,
          required: false,
        },
      ],
    });

    const makeBlockingQuestion = (key: string): PendingQuestion => ({
      key,
      turnId: 'turn-block',
      blocking: true,
      skip: 'decline',
      questions: [
        {
          id: 'confirm',
          title: '确认发布前运行完整检查？',
          options: [
            { label: '运行完整检查', value: 'full' },
            { label: '仅跑增量用例', value: 'fast' },
          ],
          allowCustom: false,
        },
      ],
    });

    interface SessionState {
      session: NativeSession;
      messages: Message[];
      steerableTurnId?: string;
      queueableTurnId?: string;
      queuedMessages: Array<{ id: string; text: string; clientMessageId: string }>;
      pendingQuestions: PendingQuestion[];
    }

    const sessions = new Map<string, SessionState>([
      [
        reactNativeId,
        {
          session: {
            nativeId: reactNativeId,
            cwd: projectDir,
            title: 'React Delivery & Questions',
            updatedAt: now,
            activity: { state: 'running', since: now },
          },
          messages: [
            { id: 'r1', turnId: 'turn-live', role: 'user', text: 'Upgrade embedded controls.' },
            { id: 'r2', turnId: 'turn-live', role: 'assistant', text: 'Working on turn-live…' },
          ],
          steerableTurnId: 'turn-live',
          queueableTurnId: 'turn-live',
          queuedMessages: [
            { id: 'q-seed-1', text: 'Seed queued follow-up', clientMessageId: 'q-seed-1' },
          ],
          pendingQuestions: [makeMultiQuestion('q-react-1')],
        },
      ],
      [
        vueNativeId,
        {
          session: {
            nativeId: vueNativeId,
            cwd: projectDir,
            title: 'Vue Delivery & Questions',
            updatedAt: now,
            activity: { state: 'running', since: now },
          },
          messages: [
            { id: 'v1', turnId: 'turn-live', role: 'user', text: 'Verify Vue embed.' },
            { id: 'v2', turnId: 'turn-live', role: 'assistant', text: 'Running Vue task…' },
          ],
          steerableTurnId: 'turn-live',
          queueableTurnId: 'turn-live',
          queuedMessages: [
            { id: 'vq-seed-1', text: 'Existing queued item', clientMessageId: 'vq-seed-1' },
          ],
          pendingQuestions: [makeMultiQuestion('q-vue-1')],
        },
      ],
      [
        blockingNativeId,
        {
          session: {
            nativeId: blockingNativeId,
            cwd: projectDir,
            title: 'Blocking Question Session',
            updatedAt: now,
            activity: { state: 'waiting-input', since: now },
          },
          messages: [
            {
              id: 'b1',
              turnId: 'turn-block',
              role: 'assistant',
              text: 'Waiting for user decision.',
            },
          ],
          queuedMessages: [],
          pendingQuestions: [makeBlockingQuestion('q-block-1')],
        },
      ],
    ]);

    const permissions: PermissionMode[] = [
      { id: 'read-only', label: '只读', description: '仅读取文件，禁止写入' },
      { id: 'ask-user', label: '请求批准', description: '执行前询问确认', isDefault: true },
    ];

    const deliverySends: Array<{
      nativeId: string;
      text: string;
      delivery?: TurnDelivery;
      settings?: ReplySettings;
    }> = [];
    const questionAnswers: Array<{ nativeId: string; response: QuestionResponse }> = [];
    let emitChange: ((change: NativeChange) => void) | undefined;

    const adapter: Adapter = {
      agent: 'codex',
      supportsTurnDelivery: true,
      list: async () => [...sessions.values()].map((s) => ({ ...s.session })),
      lookup: async (id) => {
        const entry = sessions.get(id);
        if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
        return { ...entry.session };
      },
      read: async (id) => {
        const entry = sessions.get(id);
        if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
        const hasBlocking = entry.pendingQuestions.some((q) => q.blocking);
        return {
          session: { ...entry.session },
          access: hasBlocking ? { mode: 'read-only', reason: '正在等待答复' } : { mode: 'reply' },
          canConfigureReply: true,
          replySelection: { permissionMode: 'read-only' },
          messages: [...entry.messages],
          turns: [{ id: entry.steerableTurnId ?? 'turn-block', status: 'running', startedAt: now }],
          steerableTurnId: entry.steerableTurnId,
          queueableTurnId: entry.queueableTurnId,
          queuedMessages: [...entry.queuedMessages],
          pendingQuestions: [...entry.pendingQuestions],
        };
      },
      replyModels: async () => ({
        current: { model: 'gpt-5.2', effort: 'medium' },
        controls: { model: true, effort: true },
        models: [
          {
            id: 'gpt-5.2',
            name: 'GPT-5.2',
            defaultEffort: 'medium',
            efforts: [{ id: 'medium', description: 'Balanced' }],
          },
        ],
      }),
      permissionModes: async () => permissions,
      send: async (id, text, _images, settings, context) => {
        const entry = sessions.get(id);
        if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
        deliverySends.push({ nativeId: id, text, delivery: context?.delivery, settings });
        const reqId = context?.requestId ?? randomUUID();
        if (context?.delivery?.mode === 'queue') {
          entry.queuedMessages.push({ id: reqId, text, clientMessageId: reqId });
          emitChange?.({ nativeId: id, scope: 'session' });
          return { nativeId: id, queuedId: reqId, clientMessageId: reqId };
        }
        entry.messages.push({
          id: 'steer-' + deliverySends.length,
          turnId: context?.delivery?.turnId ?? 'turn-live',
          role: 'user',
          text,
        });
        emitChange?.({ nativeId: id, scope: 'messages' });
        return {
          nativeId: id,
          turnId: context?.delivery?.turnId ?? 'turn-live',
          clientMessageId: reqId,
        };
      },
      answerQuestion: async (id, response) => {
        const entry = sessions.get(id);
        if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
        questionAnswers.push({ nativeId: id, response });
        entry.pendingQuestions = entry.pendingQuestions.filter((q) => q.key !== response.key);
        if (
          entry.pendingQuestions.length === 0 &&
          entry.session.activity?.state === 'waiting-input'
        ) {
          entry.session.activity = { state: 'idle' };
        }
        emitChange?.({ nativeId: id, scope: 'session' });
      },
      observe: async (listener) => {
        emitChange = listener;
        return () => {
          emitChange = undefined;
        };
      },
    };

    const files = new Map<string, Uint8Array>();
    let cfgJson = '{}';
    const renderHtml = (entry: string) =>
      `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/${entry}.css"></head>` +
      `<body><div id="app"></div><script>window.__PIER_CFG__=${cfgJson};</script><script type="module" src="/${entry}.js"></script></body></html>`;

    const hostServer = createServer((req, res) => {
      const url = req.url ?? '/';
      if (url === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      }
      if (url === '/react') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(renderHtml('react-dq'));
        return;
      }
      if (url === '/vue') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(renderHtml('vue-dq'));
        return;
      }
      const asset = files.get(url);
      if (!asset) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader(
        'Content-Type',
        url.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
      );
      res.end(asset);
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      hostServer.once('error', rejectListen);
      hostServer.listen(0, '127.0.0.1', resolveListen);
    });
    t.after(async () => {
      hostServer.closeAllConnections();
      await new Promise<void>((resolveClose) => hostServer.close(() => resolveClose()));
    });
    const hostAddr = hostServer.address();
    assert.ok(hostAddr && typeof hostAddr === 'object');
    const hostOrigin = `http://127.0.0.1:${hostAddr.port}`;

    const hub = await createPierHub({
      stateDir: hubDir,
      name: 'dq-test-hub',
      bindings: [{ adapter, source: projectDir }],
      policy: { allowedOrigins: [hostOrigin] },
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen({ host: '127.0.0.1', port: 0 });
    const api = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const catalog = await api.list();
    const reactSession = catalog.sessions.find((s) => s.nativeId === reactNativeId)!;
    const vueSession = catalog.sessions.find((s) => s.nativeId === vueNativeId)!;
    const blockingSession = catalog.sessions.find((s) => s.nativeId === blockingNativeId)!;
    assert.ok(reactSession && vueSession && blockingSession);

    const repoRoot = resolve('.');
    const vueRequire = createRequire(join(repoRoot, 'packages/vue/package.json'));
    const { parse, compileScript } = vueRequire('vue/compiler-sfc');

    const reactAppSrc = `
      import { createElement, useMemo, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { PierClient, createSharedEventStream } from '@ai-pier/sdk';
      import { PierSessionEmbed, PierQuestionCard } from '@ai-pier/react';
      import '@ai-pier/react/styles.css';

      const cfg = window.__PIER_CFG__;
      const standaloneQuestion = {
        key: 'standalone-local',
        turnId: 'turn-s',
        blocking: false,
        skip: 'local',
        questions: [
          {
            id: 'theme',
            title: '选择预览主题',
            options: [
              { label: '浅色', value: 'light' },
              { label: '深色', value: 'dark' },
            ],
            allowCustom: false,
          },
        ],
      };

      function App() {
        const client = useMemo(() => new PierClient({ baseUrl: cfg.hubUrl, token: cfg.token }), []);
        const stream = useMemo(() => createSharedEventStream(client), [client]);
        const [events, setEvents] = useState([]);
        return createElement('div', { style: { display: 'grid', gap: '16px', padding: '16px', maxWidth: '880px' } },
          createElement('output', { 'data-testid': 'react-dq-log' }, JSON.stringify(events)),
          createElement('section', { 'data-testid': 'react-default-embed' },
            createElement(PierSessionEmbed, {
              client,
              eventStream: stream,
              sessionId: cfg.reactSessionId,
            }),
          ),
          createElement('section', { 'data-testid': 'react-enhanced-embed' },
            createElement(PierSessionEmbed, {
              client,
              eventStream: stream,
              sessionId: cfg.reactSessionId,
              enableDeliveryControls: true,
              enableQuestions: true,
              enableReplyControls: true,
              onSent: (r) => setEvents((prev) => [...prev, r.queuedId ? 'queued:' + r.queuedId : 'sent:' + (r.turnId || r.nativeId)]),
            }),
          ),
          createElement('section', { 'data-testid': 'react-blocking-embed' },
            createElement(PierSessionEmbed, {
              client,
              eventStream: stream,
              sessionId: cfg.blockingSessionId,
              enableQuestions: true,
            }),
          ),
          createElement('section', { 'data-testid': 'react-standalone-question' },
            createElement(PierQuestionCard, {
              request: standaloneQuestion,
              onLocalSkip: (req) => setEvents((prev) => [...prev, 'local-skip:' + req.key]),
            }),
          ),
        );
      }
      createRoot(document.getElementById('app')).render(createElement(App));
    `;

    const vueSfcSrc = `<script setup lang="ts">
import { ref } from 'vue';
import { PierClient, createSharedEventStream } from '@ai-pier/sdk';
import { PierSessionEmbed, PierQuestionCard } from '@ai-pier/vue';
import '@ai-pier/vue/styles.css';
import type { PendingQuestion, QuestionResponse, Receipt } from '@ai-pier/core';

const cfg = (window as unknown as { __PIER_CFG__: Record<string, string> }).__PIER_CFG__;
const client = new PierClient({ baseUrl: cfg.hubUrl, token: cfg.token });
const stream = createSharedEventStream(client);
const events = ref<string[]>([]);

const standaloneRequest: PendingQuestion = {
  key: 'vue-standalone',
  turnId: 'turn-vs',
  blocking: false,
  skip: 'none',
  questions: [
    {
      id: 'choice',
      title: 'Pick standalone option',
      options: [
        { label: 'Alpha', value: 'alpha', description: 'First choice' },
        { label: 'Beta', value: 'beta', description: 'Second choice' },
      ],
      allowCustom: false,
    },
  ],
};

function onSent(receipt: Receipt) {
  events.value = [...events.value, receipt.queuedId ? 'vue-queued:' + receipt.queuedId : 'vue-sent:' + (receipt.turnId || receipt.nativeId)];
}
async function submitStandalone(response: QuestionResponse) {
  events.value = [...events.value, 'vue-standalone-submit:' + response.action];
}
function onStandaloneAnswered(response: QuestionResponse) {
  events.value = [...events.value, 'vue-standalone-answered:' + response.key];
}
</script>
<template>
  <div style="display:grid;gap:16px;padding:16px;max-width:880px">
    <output data-testid="vue-dq-log">{{ JSON.stringify(events) }}</output>
    <section data-testid="vue-default-embed">
      <PierSessionEmbed :client="client" :event-stream="stream" :session-id="cfg.vueSessionId" locale="en" />
    </section>
    <section data-testid="vue-enhanced-embed">
      <PierSessionEmbed
        :client="client"
        :event-stream="stream"
        :session-id="cfg.vueSessionId"
        enable-delivery-controls
        enable-questions
        enable-reply-controls
        locale="en"
        @sent="onSent"
      />
    </section>
    <section data-testid="vue-standalone-question">
      <PierQuestionCard
        :request="standaloneRequest"
        :on-submit="submitStandalone"
        locale="en"
        @answered="onStandaloneAnswered"
      />
    </section>
  </div>
</template>
`;
    await writeFile(join(workRoot, 'VueDQApp.vue'), vueSfcSrc);

    const workspaceAlias = {
      '@ai-pier/sdk': join(repoRoot, 'packages/sdk/src/index.ts'),
      '@ai-pier/react': join(repoRoot, 'packages/react/src/index.ts'),
      '@ai-pier/react/styles.css': join(repoRoot, 'packages/react/src/flow.css'),
      '@ai-pier/vue': join(repoRoot, 'packages/vue/src/index.ts'),
      '@ai-pier/vue/styles.css': join(repoRoot, 'packages/vue/styles.css'),
    };

    const [reactBundle, vueBundle] = await Promise.all([
      build({
        stdin: {
          contents: reactAppSrc,
          sourcefile: 'react-dq.ts',
          resolveDir: join(repoRoot, 'apps/web'),
          loader: 'ts',
        },
        alias: workspaceAlias,
        outdir: 'react-out',
        entryNames: 'react-dq',
        bundle: true,
        format: 'esm',
        jsx: 'automatic',
        define: { 'process.env.NODE_ENV': '"production"' },
        write: false,
      }),
      build({
        stdin: {
          contents: `import { createApp } from 'vue'; import VueDQApp from './VueDQApp.vue'; createApp(VueDQApp).mount('#app');`,
          sourcefile: 'vue-dq.ts',
          resolveDir: workRoot,
          loader: 'ts',
        },
        nodePaths: [join(repoRoot, 'packages/vue/node_modules'), join(repoRoot, 'node_modules')],
        alias: workspaceAlias,
        outdir: 'vue-out',
        entryNames: 'vue-dq',
        bundle: true,
        format: 'esm',
        jsx: 'automatic',
        define: {
          'process.env.NODE_ENV': '"development"',
          __VUE_OPTIONS_API__: 'true',
          __VUE_PROD_DEVTOOLS__: 'false',
          __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
        },
        plugins: [
          {
            name: 'vue-sfc',
            setup(builder) {
              builder.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
                const { descriptor, errors } = parse(await readFile(path, 'utf8'), {
                  filename: path,
                });
                assert.deepEqual(errors, []);
                const script = compileScript(descriptor, { id: 'vue-dq', inlineTemplate: true });
                return { contents: script.content, loader: 'ts', resolveDir: dirname(path) };
              });
            },
          },
        ],
        write: false,
      }),
    ]);

    for (const f of [...reactBundle.outputFiles, ...vueBundle.outputFiles]) {
      files.set('/' + basename(f.path), f.contents);
    }

    cfgJson = JSON.stringify({
      hubUrl,
      token: hub.masterToken,
      reactSessionId: reactSession.id,
      vueSessionId: vueSession.id,
      blockingSessionId: blockingSession.id,
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());

    // === 1. React E2E verification ===
    const reactPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    reactPage.setDefaultTimeout(12_000);
    const reactErrors: string[] = [];
    reactPage.on('pageerror', (err) => reactErrors.push(err.message));
    reactPage.on('console', (msg) => {
      if (msg.type() === 'error') reactErrors.push(msg.text());
    });

    await reactPage.goto(`${hostOrigin}/react`);

    // 1a. Default embed keeps progressive delivery controls & questions disabled
    const reactDefault = reactPage.getByTestId('react-default-embed');
    await reactDefault.getByText('Working on turn-live…').waitFor();
    assert.equal(await reactDefault.getByTestId('pier-embed-delivery-switch').count(), 0);
    assert.equal(await reactDefault.getByTestId('pier-embed-queue-preview').count(), 0);
    assert.equal(await reactDefault.getByTestId('pier-question-card').count(), 0);

    // 1b. Enhanced React embed: read-only permission label, steer, queue, queued preview, multi-step question card
    const reactEnhanced = reactPage.getByTestId('react-enhanced-embed');
    await reactEnhanced.getByTestId('pier-embed-delivery-switch').waitFor();
    await reactEnhanced.getByTestId('pier-embed-controls-toggle').getByText('只读').waitFor();
    await reactEnhanced.getByTestId('pier-embed-queue-preview').getByText('已排队 1 条').waitFor();

    // Send steer message (default mode)
    await reactEnhanced.getByTestId('pier-embed-input').fill('Steer guidance now');
    await reactEnhanced.getByTestId('pier-embed-send-btn').click();
    await reactPage.getByTestId('react-dq-log').filter({ hasText: 'sent:turn-live' }).waitFor();
    assert.equal(deliverySends.length, 1);
    assert.equal(deliverySends[0].text, 'Steer guidance now');
    assert.deepEqual(deliverySends[0].delivery, { mode: 'steer', turnId: 'turn-live' });
    assert.equal(deliverySends[0].settings, undefined);

    // Switch to queue mode & send queued message
    await reactEnhanced.getByTestId('pier-embed-delivery-queue').click();
    await reactEnhanced.getByTestId('pier-embed-input').fill('Queued follow-up after turn');
    await reactEnhanced.getByTestId('pier-embed-send-btn').click();
    await reactEnhanced.getByTestId('pier-embed-queue-preview').getByText('已排队 2 条').waitFor();
    await reactEnhanced.getByTestId('pier-embed-queue-preview').locator('summary').click();
    await reactEnhanced
      .getByTestId('pier-embed-queue-preview')
      .getByText('Queued follow-up after turn')
      .waitFor();
    assert.equal(deliverySends.length, 2);
    assert.deepEqual(deliverySends[1].delivery, { mode: 'queue', turnId: 'turn-live' });

    // Answer multi-step, multi-select + custom text question card
    const reactQ = reactEnhanced.getByTestId('pier-question-card');
    await reactQ.getByText('选择本次交付目标').waitFor();
    await reactQ.locator('[data-option-value="react"]').click();
    await reactQ.locator('[data-option-value="vue"]').click();
    await reactQ.getByTestId('pier-question-custom-input').fill('strict boundary');
    await reactQ.getByTestId('pier-question-submit').click();
    await reactQ.getByText('补充验收说明').waitFor();
    await reactQ.getByTestId('pier-question-custom-input').fill('verify desktop and mobile');
    await reactQ.getByTestId('pier-question-submit').click();
    await reactEnhanced.getByTestId('pier-question-notice').getByText('已发送答复').waitFor();
    assert.equal(questionAnswers.length, 1);
    assert.deepEqual(questionAnswers[0], {
      nativeId: reactNativeId,
      response: {
        key: 'q-react-1',
        action: 'submit',
        answers: {
          targets: ['react', 'vue'],
          targets_custom: ['strict boundary'],
          verify: ['verify desktop and mobile'],
        },
      },
    });

    // 1c. Blocking question renders even when access.mode === 'read-only', and supports skip: 'decline'
    const reactBlocking = reactPage.getByTestId('react-blocking-embed');
    const blockingCard = reactBlocking.getByTestId('pier-question-card');
    await blockingCard.getByText('确认发布前运行完整检查？').waitFor();
    await blockingCard.getByTestId('pier-question-skip').click();
    await reactBlocking.getByTestId('pier-question-notice').getByText('已跳过问题').waitFor();
    assert.equal(questionAnswers.length, 2);
    assert.deepEqual(questionAnswers[1], {
      nativeId: blockingNativeId,
      response: { key: 'q-block-1', action: 'skip' },
    });

    // 1d. Standalone React PierQuestionCard supports collapse/reopen and skip: 'local'
    const reactStandalone = reactPage.getByTestId('react-standalone-question');
    await reactStandalone.getByTestId('pier-question-collapse').click();
    await reactStandalone.getByTestId('pier-question-reopen').click();
    await reactStandalone.getByTestId('pier-question-skip').click();
    await reactPage
      .getByTestId('react-dq-log')
      .filter({ hasText: 'local-skip:standalone-local' })
      .waitFor();

    assert.deepEqual(
      reactErrors,
      [],
      'React delivery/questions page should have zero console/page errors',
    );
    await reactPage.close();

    // === 2. Vue 3 E2E verification ===
    const vuePage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    vuePage.setDefaultTimeout(12_000);
    const vueIssues: string[] = [];
    vuePage.on('pageerror', (err) => vueIssues.push(err.message));
    vuePage.on('console', (msg) => {
      if (
        msg.type() === 'error' ||
        (msg.type() === 'warning' && msg.text().includes('[Vue warn]'))
      ) {
        vueIssues.push(msg.text());
      }
    });

    await vuePage.goto(`${hostOrigin}/vue`);

    // 2a. Default Vue embed hides progressive controls
    const vueDefault = vuePage.getByTestId('vue-default-embed');
    await vueDefault.getByText('Running Vue task…').waitFor();
    assert.equal(await vueDefault.getByTestId('pier-embed-delivery-switch').count(), 0);
    assert.equal(await vueDefault.getByTestId('pier-question-card').count(), 0);

    // 2b. Enhanced Vue embed (en locale): Read-only permission label, steer, queue, question card
    const vueEnhanced = vuePage.getByTestId('vue-enhanced-embed');
    await vueEnhanced.getByTestId('pier-embed-delivery-switch').waitFor();
    await vueEnhanced.getByTestId('pier-embed-controls-toggle').getByText('Read-only').waitFor();
    await vueEnhanced.getByTestId('pier-embed-queue-preview').getByText('1 queued').waitFor();

    await vueEnhanced.getByTestId('pier-embed-input').fill('Vue steer note');
    await vueEnhanced.getByTestId('pier-embed-send-btn').click();
    await vuePage.getByTestId('vue-dq-log').filter({ hasText: 'vue-sent:turn-live' }).waitFor();
    assert.deepEqual(deliverySends.at(-1)?.delivery, { mode: 'steer', turnId: 'turn-live' });

    await vueEnhanced.getByTestId('pier-embed-delivery-queue').click();
    await vueEnhanced.getByTestId('pier-embed-input').fill('Vue queued follow-up');
    await vueEnhanced.getByTestId('pier-embed-send-btn').click();
    await vueEnhanced.getByTestId('pier-embed-queue-preview').getByText('2 queued').waitFor();
    assert.deepEqual(deliverySends.at(-1)?.delivery, { mode: 'queue', turnId: 'turn-live' });

    const vueQ = vueEnhanced.getByTestId('pier-question-card');
    await vueQ.locator('[data-option-value="vue"]').click();
    await vueQ.getByTestId('pier-question-submit').click();
    await vueQ.getByTestId('pier-question-submit').click();
    await vueEnhanced.getByTestId('pier-question-notice').getByText('Answer submitted').waitFor();
    assert.deepEqual(questionAnswers.at(-1), {
      nativeId: vueNativeId,
      response: {
        key: 'q-vue-1',
        action: 'submit',
        answers: { targets: ['vue'] },
      },
    });

    // 2c. Standalone Vue PierQuestionCard
    const vueStandalone = vuePage.getByTestId('vue-standalone-question');
    await vueStandalone.locator('[data-option-value="alpha"]').click();
    await vueStandalone.getByTestId('pier-question-submit').click();
    await vuePage
      .getByTestId('vue-dq-log')
      .filter({ hasText: 'vue-standalone-answered:vue-standalone' })
      .waitFor();

    assert.deepEqual(
      vueIssues,
      [],
      'Vue delivery/questions page should have zero errors or Vue warnings',
    );
    await vuePage.close();
  },
);
