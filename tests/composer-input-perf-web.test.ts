import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { build as esbuild } from 'esbuild';
import { chromium } from 'playwright';

const HARNESS_ENTRY = `
import React, { Profiler, useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Compartment } from '@codemirror/state';
import { PlanDock } from '../../packages/react/src/PlanDock.tsx';
import { RunningBar } from './src/RunningBar.tsx';
import { ExecutionPanel } from './src/ExecutionPanel.tsx';
import { MarkdownEditorCodeMirror } from './src/MarkdownEditorCodeMirror.tsx';
import { LocaleProvider } from './src/i18n.tsx';
import { useComposerDraftActions } from './src/useComposerDraftActions.ts';
import { useComposerSettingsControls } from './src/useComposerSettingsControls.ts';
import { useMentionPicker } from './src/useMentionPicker.ts';
import { loadDraftSnapshot, flushPendingDrafts } from './src/draft-persistence.ts';
import { subscribeComposerDraft, writeComposerDraft } from './src/draft-events.ts';

const metrics = {
  planDockRenders: 0,
  runningBarRenders: 0,
  executionPanelRenders: 0,
  compartmentReconfigures: 0,
  mentionReconfigures: 0,
};

const origReconfigure = Compartment.prototype.reconfigure;
Compartment.prototype.reconfigure = function patchedReconfigure(content) {
  metrics.compartmentReconfigures += 1;
  if (content && typeof content === 'object' && 'facet' in content) {
    metrics.mentionReconfigures += 1;
  }
  return origReconfigure.call(this, content);
};

window.__PERF_METRICS__ = metrics;

const detail = {
  session: {
    id: 'sess-perf',
    title: 'Perf Session',
    agent: 'codex',
    cwd: '/tmp/work',
    updatedAt: '2026-12-25T00:00:00.000Z',
    activity: { state: 'idle' },
  },
  access: { mode: 'reply' },
  messages: [
    {
      id: 'm1',
      role: 'assistant',
      at: '2026-12-25T00:00:00.000Z',
      parts: [
        {
          type: 'plan',
          text: 'Test plan',
          steps: [{ text: 'Step 1', status: 'in_progress' }],
        },
      ],
    },
  ],
  turns: [],
  canConfigureReply: true,
  acceptsImages: false,
  replySelection: { model: 'gpt-5', permissionMode: 'default' },
};

const sessions = [
  detail.session,
  {
    id: 'peer-1',
    title: 'Backend Service',
    agent: 'codex',
    cwd: '/tmp/backend',
    updatedAt: '2026-12-25T00:00:00.000Z',
    activity: { state: 'idle' },
  },
];

const fakeClient = {
  runtimes: async () => [],
  providers: async () => [],
  models: async () => ({ models: [], controls: { model: true } }),
  permissionModes: async () => [],
  setSessionPermissionMode: async () => ({}),
};

const emptyProviders = [];
const emptyRuntimes = [];

function Harness() {
  const id = 'sess-perf';
  const editorRef = useRef(null);
  const [pendingFork, setPendingFork] = useState(null);
  const subscribeDraft = useCallback((listener) => subscribeComposerDraft(listener, id), [id]);
  const getSnapshot = useCallback(() => loadDraftSnapshot(id), [id]);
  const draft = useSyncExternalStore(subscribeDraft, getSnapshot);
  const draftActions = useComposerDraftActions({ id, acceptsImages: false, editorRef });
  const picker = useMentionPicker({
    sessions,
    mentions: draft.mentions,
    excludeSessionId: id,
    currentTitle: detail.session.title,
    currentCwd: detail.session.cwd,
    onPick: draftActions.pickMention,
  });
  const { changeModel, changePermission } = useComposerSettingsControls({
    id,
    client: fakeClient,
    detail,
    pendingFork,
    setPendingFork,
    forkMode: false,
    occupied: false,
    connectionDisconnected: false,
    stale: false,
  });
  const modelValue = useMemo(
    () =>
      draft.settings?.model || draft.settings?.effort
        ? { model: draft.settings.model, effort: draft.settings.effort }
        : undefined,
    [draft.settings?.model, draft.settings?.effort],
  );
  const onOpenFile = useCallback(() => {}, []);
  const onSubmit = useCallback(() => {}, []);
  const handleChange = useCallback(
    (nextText, caret) => {
      draftActions.updateText(nextText);
      picker.trackQuery(nextText, caret);
    },
    [draftActions, picker],
  );

  window.__HARNESS_API__ = {
    addMention: () => {
      const cur = loadDraftSnapshot(id);
      writeComposerDraft(id, {
        ...cur,
        mentions: [{ sessionId: 'peer-1', title: 'Backend Service', agent: 'codex' }],
      });
    },
    removeMention: () => {
      const cur = loadDraftSnapshot(id);
      writeComposerDraft(id, { ...cur, mentions: undefined });
    },
    flush: () => flushPendingDrafts(),
    getEditorValue: () => editorRef.current?.getValue() ?? '',
    getCaret: () => editorRef.current?.getCaret() ?? -1,
    getSnapshot: () => loadDraftSnapshot(id),
  };

  return (
    <div className="composer">
      <Profiler id="plan-dock" onRender={() => { metrics.planDockRenders += 1; }}>
        <PlanDock
          sessionId={id}
          messages={detail.messages}
          turns={detail.turns}
          active={false}
          locale="zh"
          onOpenFile={onOpenFile}
        />
      </Profiler>
      <Profiler id="running-bar" onRender={() => { metrics.runningBarRenders += 1; }}>
        <RunningBar
          detail={detail}
          client={fakeClient}
          stale={false}
          questionOpen={false}
        />
      </Profiler>
      <MarkdownEditorCodeMirror
        ref={editorRef}
        variant="composer"
        resetKey={id}
        id="reply"
        testId="reply-input"
        value={draft.text}
        submitOnEnter
        mentionTitles={picker.mentionTitles}
        onChange={handleChange}
        onSelectionChange={picker.trackQuery}
        onSubmit={onSubmit}
        onMentionKeyDown={picker.onMentionKeyDown}
      />
      <Profiler id="execution-panel" onRender={() => { metrics.executionPanelRenders += 1; }}>
        <ExecutionPanel
          mode="session"
          client={fakeClient}
          sessionId={id}
          cwd={detail.session.cwd}
          agent={detail.session.agent}
          runtimes={emptyRuntimes}
          providers={emptyProviders}
          modelConfigurable
          modelValue={modelValue}
          modelCurrent={detail.replySelection}
          onChangeModel={changeModel}
          showPermissions
          permissionMode={draft.settings?.permissionMode}
          onChangePermission={changePermission}
          disabled={false}
          testId="composer-exec-trigger"
        />
      </Profiler>
    </div>
  );
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity } },
});
createRoot(document.getElementById('root')).render(
  <QueryClientProvider client={queryClient}>
    <LocaleProvider>
      <Harness />
    </LocaleProvider>
  </QueryClientProvider>,
);
`;

test('Chromium React Profiler + CodeMirror: typing triggers 0 PlanDock/RunningBar/ExecutionPanel re-renders, 0 mentionsComp.reconfigure, 0 sync localStorage.setItem, and preserves Chinese IME', async () => {
  const webDir = resolve('apps/web');
  const built = await esbuild({
    stdin: {
      contents: HARNESS_ENTRY,
      resolveDir: webDir,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    write: false,
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });
  const bundleJs = built.outputFiles[0]!.text;
  const html = `<!doctype html><html><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`;

  const server = createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(bundleJs);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/`;

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    // Pre-seed 50x10KB drafts and instrument localStorage.setItem / key().
    await page.addInitScript(() => {
      const w = window as unknown as {
        __STORAGE_SPY__: { setItem: number; key: number; reset(): void };
      };
      const payload = 'x'.repeat(10 * 1024);
      const now = Date.now();
      for (let i = 0; i < 50; i++) {
        localStorage.setItem(
          `ai-pier.draft.seed-${i}`,
          JSON.stringify({ text: `${i}:${payload}`, updatedAt: now - (50 - i) * 1000 }),
        );
      }
      const spy = {
        setItem: 0,
        key: 0,
        reset() {
          spy.setItem = 0;
          spy.key = 0;
        },
      };
      const origSet = Storage.prototype.setItem;
      const origKey = Storage.prototype.key;
      Storage.prototype.setItem = function patchedSetItem(k: string, v: string) {
        if (this === window.localStorage) spy.setItem += 1;
        return origSet.call(this, k, v);
      };
      Storage.prototype.key = function patchedKey(index: number) {
        if (this === window.localStorage) spy.key += 1;
        return origKey.call(this, index);
      };
      w.__STORAGE_SPY__ = spy;
    });

    await page.goto(url, { waitUntil: 'networkidle' });
    const editor = page.locator('[data-testid="reply-input"]');
    await editor.waitFor({ state: 'visible' });
    await editor.click();

    // Capture baseline metrics after initial mount.
    const before = await page.evaluate(() => {
      const w = window as unknown as {
        __PERF_METRICS__: {
          planDockRenders: number;
          runningBarRenders: number;
          executionPanelRenders: number;
          mentionReconfigures: number;
        };
        __STORAGE_SPY__: { setItem: number; key: number; reset(): void };
      };
      w.__STORAGE_SPY__.reset();
      return { ...w.__PERF_METRICS__ };
    });

    // Type 15 characters rapidly (well within 280ms debounce).
    await page.keyboard.type('hello world 123', { delay: 5 });

    const duringTyping = await page.evaluate(() => {
      const w = window as unknown as {
        __PERF_METRICS__: {
          planDockRenders: number;
          runningBarRenders: number;
          executionPanelRenders: number;
          mentionReconfigures: number;
        };
        __STORAGE_SPY__: { setItem: number; key: number };
        __HARNESS_API__: {
          getEditorValue(): string;
          getCaret(): number;
          getSnapshot(): unknown;
        };
      };
      const s1 = w.__HARNESS_API__.getSnapshot();
      const s2 = w.__HARNESS_API__.getSnapshot();
      return {
        metrics: { ...w.__PERF_METRICS__ },
        storage: { setItem: w.__STORAGE_SPY__.setItem, key: w.__STORAGE_SPY__.key },
        value: w.__HARNESS_API__.getEditorValue(),
        caret: w.__HARNESS_API__.getCaret(),
        snapshotStable: Object.is(s1, s2),
      };
    });

    assert.equal(duringTyping.value, 'hello world 123');
    assert.equal(duringTyping.caret, 15);
    assert.equal(duringTyping.snapshotStable, true, 'getSnapshot must be Object.is stable');
    assert.equal(
      duringTyping.metrics.planDockRenders - before.planDockRenders,
      0,
      'PlanDock must have 0 re-renders during typing',
    );
    assert.equal(
      duringTyping.metrics.runningBarRenders - before.runningBarRenders,
      0,
      'RunningBar must have 0 re-renders during typing',
    );
    assert.equal(
      duringTyping.metrics.executionPanelRenders - before.executionPanelRenders,
      0,
      'ExecutionPanel must have 0 re-renders during typing',
    );
    assert.equal(
      duringTyping.metrics.mentionReconfigures - before.mentionReconfigures,
      0,
      'mentionsComp.reconfigure must trigger 0 times during ordinary typing',
    );
    assert.equal(duringTyping.storage.setItem, 0, '0 sync localStorage.setItem during typing');
    assert.equal(duringTyping.storage.key, 0, '0 sync localStorage.key() scans during typing');

    // Wait for trailing debounce to flush once.
    await page.waitForTimeout(380);
    const afterDebounce = await page.evaluate(() => {
      const w = window as unknown as { __STORAGE_SPY__: { setItem: number } };
      return {
        setItem: w.__STORAGE_SPY__.setItem,
        stored: localStorage.getItem('ai-pier.draft.sess-perf'),
      };
    });
    assert.equal(afterDebounce.setItem, 1, 'debounce flushes once to localStorage');
    assert.ok(afterDebounce.stored?.includes('hello world 123'));

    // Adding & removing a real mention MUST trigger mentionsComp.reconfigure.
    const mentionDelta = await page.evaluate(() => {
      const w = window as unknown as {
        __PERF_METRICS__: { mentionReconfigures: number };
        __HARNESS_API__: { addMention(): void; removeMention(): void };
      };
      const startCount = w.__PERF_METRICS__.mentionReconfigures;
      w.__HARNESS_API__.addMention();
      return startCount;
    });
    await page.waitForTimeout(30);
    const afterAdd = await page.evaluate(() => {
      const w = window as unknown as {
        __PERF_METRICS__: { mentionReconfigures: number };
        __HARNESS_API__: { removeMention(): void };
      };
      const count = w.__PERF_METRICS__.mentionReconfigures;
      w.__HARNESS_API__.removeMention();
      return count;
    });
    await page.waitForTimeout(30);
    const afterRemove = await page.evaluate(() => {
      const w = window as unknown as { __PERF_METRICS__: { mentionReconfigures: number } };
      return w.__PERF_METRICS__.mentionReconfigures;
    });
    assert.equal(afterAdd - mentionDelta, 1, 'adding mention reconfigures mentionsComp once');
    assert.equal(afterRemove - afterAdd, 1, 'removing mention reconfigures mentionsComp once');

    // Real Chinese IME composition via CDP: must not drop characters or misplace caret.
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.imeSetComposition', {
      text: 'ni',
      selectionStart: 2,
      selectionEnd: 2,
    });
    await cdp.send('Input.imeSetComposition', {
      text: '你好',
      selectionStart: 2,
      selectionEnd: 2,
    });
    await cdp.send('Input.insertText', { text: '你好世界' });
    await page.waitForTimeout(30);

    const imeResult = await page.evaluate(() => {
      const w = window as unknown as {
        __HARNESS_API__: { getEditorValue(): string; getCaret(): number };
      };
      return {
        value: w.__HARNESS_API__.getEditorValue(),
        caret: w.__HARNESS_API__.getCaret(),
      };
    });
    assert.equal(imeResult.value, 'hello world 123你好世界');
    assert.equal(imeResult.caret, 'hello world 123你好世界'.length);
  } finally {
    await browser.close();
    server.close();
  }
});
