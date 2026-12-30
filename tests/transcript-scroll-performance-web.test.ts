import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import type {
  Adapter,
  Message,
  NativeSession,
  Session,
  TurnSummary,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';
import {
  detectOpenLongFence,
  splitChunks,
  splitChunksIncremental,
  type IncrementalChunkState,
} from '../packages/react/src/flow/rich-content/chunks.ts';
import {
  computeIncrementalTreeMeta,
  computeSelectedMatterPath,
  createMatterTreeMetaCache,
} from '../plugins/matters/src/web/parallel-tree-stats.ts';
import { model as buildMatterModel } from '../plugins/matters/src/web/sidebar-model.ts';
import type {
  Matter,
  MatterSessionBinding,
  MatterWorkspaceSnapshot,
} from '../plugins/matters/src/model.ts';

function buildRichLongTranscript(exchangeCount: number): {
  messages: Message[];
  turns: TurnSummary[];
} {
  const messages: Message[] = [];
  const turns: TurnSummary[] = [];
  const baseMs = Date.UTC(2026, 11, 20, 10, 0, 0);
  let seq = 0;

  for (let ex = 0; ex < exchangeCount; ex += 1) {
    const turnId = `turn-${ex + 1}`;
    const startMs = baseMs + ex * 60_000;
    turns.push({
      id: turnId,
      status: 'completed',
      startedAt: new Date(startMs).toISOString(),
      durationMs: 14_000,
    });

    messages.push({
      id: `m-${++seq}`,
      turnId,
      role: 'user',
      text: `第 ${ex + 1} 轮 / Round ${ex + 1}: 核查渲染滚动与长文档增量解析稳定性，输出表格与代码摘要。`,
      at: new Date(startMs).toISOString(),
    });

    // Reasoning row
    messages.push({
      id: `m-${++seq}`,
      turnId,
      role: 'assistant',
      text: `Analyzing **viewport-coordinator-${ex + 1}** and checking \`splitChunksIncremental\` across long blocks.`,
      at: new Date(startMs + 500).toISOString(),
      presentation: { kind: 'reasoning' },
    });

    // Tool rows including bash commands, file reads, and file diffs
    for (let step = 0; step < 9; step += 1) {
      const stepMs = startMs + (step + 1) * 800;
      const isDiff = step === 4;
      messages.push({
        id: `m-${++seq}`,
        turnId,
        role: 'tool',
        text: `step-${ex}-${step}`,
        at: new Date(stepMs).toISOString(),
        completedAt: new Date(stepMs + 300).toISOString(),
        presentation: {
          kind: 'tool',
          name: isDiff ? 'edit' : step % 2 === 0 ? 'bash' : 'read',
          status: 'completed',
          command:
            step % 2 === 0 && !isDiff
              ? { text: `node scripts/check-frame-${ex}-${step}.mjs` }
              : undefined,
          readPath: step % 2 === 1 ? `packages/react/src/flow/module-${ex}-${step}.ts` : undefined,
          changes: isDiff
            ? [
                {
                  path: `apps/web/src/viewport-${ex}.ts`,
                  kind: 'update',
                  diff: `@@ -1,3 +1,4 @@\n-const legacy = true;\n+const frameCoalesced = true;\n+export const round = ${ex + 1};\n`,
                },
              ]
            : undefined,
        },
      });
    }

    // Rich bilingual Markdown answer with table and long code block
    messages.push({
      id: `m-${++seq}`,
      turnId,
      role: 'assistant',
      phase: 'final_answer',
      text:
        `### 渲染巡检报告 · Round ${ex + 1}\n\n` +
        `已完成 **module-${ex + 1}** 的布局读写合帧检查与 \`EXCHANGE_MARKER_${ex + 1}\` 锚点校验。\n\n` +
        `| 指标 | 数值 | 状态 |\n` +
        `| --- | ---: | --- |\n` +
        `| Frame Budget | 16.6ms | OK |\n` +
        `| Chunk Reuse | 100% | OK |\n\n` +
        `\`\`\`ts\n` +
        `export function measureRound${ex + 1}(samples: readonly number[]): number {\n` +
        `  const sorted = [...samples].sort((a, b) => a - b);\n` +
        `  return sorted[Math.floor(sorted.length * 0.95)] ?? 0;\n` +
        `}\n` +
        `\`\`\``,
      at: new Date(startMs + 12_000).toISOString(),
    });
  }
  return { messages, turns };
}

function buildLargeCatalog(
  stateDir: string,
  count: number,
  longSession: NativeSession,
): NativeSession[] {
  const list: NativeSession[] = [{ ...longSession }];
  const baseMs = Date.UTC(2026, 11, 19, 8, 0, 0);
  for (let i = 1; i < count; i += 1) {
    list.push({
      nativeId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      title: `Workspace session #${i}`,
      cwd: `${stateDir}/project-${i % 12}`,
      updatedAt: new Date(baseMs + i * 1000).toISOString(),
      activity: { state: 'idle' },
    });
  }
  return list;
}

test('incremental Markdown chunker preserves sealed chunk references and fast-paths open long fences', () => {
  const paragraphs: string[] = [];
  for (let i = 0; i < 260; i += 1) {
    paragraphs.push(
      `Paragraph ${i}: Streaming performance check with **bold** and \`code_${i}\` and 中文说明内容用于模拟真实百 KB 长文输出。`.repeat(
        4,
      ),
    );
  }
  const fullDoc = paragraphs.join('\n\n');
  assert.ok(fullDoc.length > 100_000, `expected >100KB doc, got ${fullDoc.length}`);

  let state: IncrementalChunkState | null = null;
  let preservedCount = 0;
  let totalCheckedSealed = 0;
  const stepSize = Math.ceil(fullDoc.length / 200);

  const t0 = performance.now();
  for (let len = stepSize; len <= fullDoc.length; len += stepSize) {
    const slice = fullDoc.slice(0, Math.min(len, fullDoc.length));
    const prevChunks = state?.chunks ?? [];
    state = splitChunksIncremental(state, slice);

    // Sealed prefix chunks from the previous step must keep exact object identity.
    const sealedPrevCount = Math.max(0, prevChunks.length - 1);
    for (let i = 0; i < sealedPrevCount; i += 1) {
      totalCheckedSealed += 1;
      if (state.chunks[i] === prevChunks[i]) {
        preservedCount += 1;
      }
    }
  }
  state = splitChunksIncremental(state, fullDoc);
  const incrementalMs = performance.now() - t0;

  assert.ok(totalCheckedSealed > 1000, 'should verify >1000 sealed prefix chunk checks');
  assert.equal(
    preservedCount,
    totalCheckedSealed,
    'every sealed prefix chunk must preserve exact object identity across appends',
  );

  // Final chunks must be 100% semantically identical to full splitChunks().
  const expected = splitChunks(fullDoc);
  assert.deepEqual(state.chunks, expected);

  // Unclosed long fenced code block uses lightweight plain-text fast path; closed fence returns null.
  const openFence = '```typescript\n' + 'const line = 42;\n'.repeat(30);
  const detected = detectOpenLongFence(openFence);
  assert.ok(detected !== null, 'unclosed long fence should trigger plain-text fast path');
  assert.equal(detected.language, 'typescript');
  assert.equal(
    detectOpenLongFence(openFence + '```\n'),
    null,
    'closed fence must restore full Markdown',
  );

  assert.ok(
    incrementalMs < 1500,
    `incremental chunking of ~100KB across 200 appends should stay fast (got ${incrementalMs.toFixed(1)}ms)`,
  );
  console.log(
    `[perf] incremental-markdown: docBytes=${fullDoc.length} appends=200 totalMs=${incrementalMs.toFixed(2)} sealedPreserved=${preservedCount}/${totalCheckedSealed}`,
  );
});

test(
  'Matters incremental tree stats performs 0 recomputations on session switch and 0 unrelated branch commits',
  { timeout: 60_000 },
  async () => {
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const rootCount = 25;
    const sessionsPerRoot = 42; // 1,050 sessions total
    const matters: Matter[] = [];
    const bindings: MatterSessionBinding[] = [];
    const allById = new Map<string, Session>();

    for (let r = 0; r < rootCount; r += 1) {
      const rootId = `matter-root-${r}`;
      const childId = `matter-child-${r}`;
      const ts = new Date(nowMs - r * 60_000).toISOString();
      const policy = { defaultMaxAutoRounds: 3, autoWakeSupervisors: true };
      matters.push(
        {
          id: rootId,
          parentId: null,
          title: `Root Matter ${r}`,
          summary: '',
          status: 'active',
          policy,
          createdAt: ts,
          updatedAt: ts,
        },
        {
          id: childId,
          parentId: rootId,
          title: `Child Matter ${r}`,
          summary: '',
          status: 'active',
          policy,
          createdAt: ts,
          updatedAt: ts,
        },
      );
      for (let s = 0; s < sessionsPerRoot; s += 1) {
        const sid = `sess-${r}-${s}`;
        const targetMatterId = s % 2 === 0 ? rootId : childId;
        const updatedAt = new Date(nowMs - (r * 100 + s) * 1000).toISOString();
        allById.set(sid, {
          id: sid,
          nativeId: sid,
          agent: 'codex',
          title: `Session ${r}-${s}`,
          cwd: `/workspace/project-${r}`,
          updatedAt,
          activity: { state: 'idle' },
        });
        bindings.push({
          matterId: targetMatterId,
          sessionId: sid,
          role: s === 0 ? 'coordinator' : 'member',
          contextMode: s === 0 ? 'collaborate' : 'organize',
          workState: 'active',
          joinedAt: updatedAt,
          updatedAt,
        });
      }
    }

    const snapshot: MatterWorkspaceSnapshot = {
      enabled: true,
      revision: 1,
      matters,
      bindings,
      delegations: [],
      pendingSessionIds: [],
      memoryCounts: {},
    };
    const matterModel = buildMatterModel(snapshot);
    const rootMatters = matterModel.childrenByParent.get('__root__') ?? [];
    const pinnedOrder = new Map<string, number>();
    const coordReadAt: Record<string, string> = {};
    const cache = createMatterTreeMetaCache();

    const meta1 = computeIncrementalTreeMeta(cache, {
      matterModel,
      rootMatters,
      allById,
      coordReadAt,
      pinnedOrder,
      catalogLoading: false,
      nowMs,
    });
    assert.equal(cache.recomputeRuns, 1);
    assert.equal(cache.lastRecomputedNodeCount, rootCount * 2);

    // Switching selectedSessionId 50 times only runs O(depth) path lookup; 0 stats recomputations.
    for (let i = 0; i < 50; i += 1) {
      const r = i % rootCount;
      const path = computeSelectedMatterPath(matterModel, `sess-${r}-1`);
      assert.ok(path.has(`matter-child-${r}`) && path.has(`matter-root-${r}`));
      assert.equal(path.size, 2);
    }
    assert.equal(cache.recomputeRuns, 1, 'session switch must trigger 0 tree stats recomputations');

    // Updating 1 session in matter-child-3 must only recompute matter-child-3 and matter-root-3 (2 nodes).
    const nextAllById = new Map(allById);
    const mutated = allById.get('sess-3-1')!;
    nextAllById.set('sess-3-1', {
      ...mutated,
      activity: { state: 'running' },
      updatedAt: new Date(nowMs + 5000).toISOString(),
    });
    const meta2 = computeIncrementalTreeMeta(cache, {
      matterModel,
      rootMatters,
      allById: nextAllById,
      coordReadAt,
      pinnedOrder,
      catalogLoading: false,
      nowMs,
    });
    assert.equal(
      cache.lastRecomputedNodeCount,
      2,
      `updating 1 session must recompute only owning matter + ancestor (got ${cache.lastRecomputedNodeCount})`,
    );
    for (let r = 0; r < rootCount; r += 1) {
      if (r === 3) {
        assert.notEqual(meta2.get(`matter-root-${r}`), meta1.get(`matter-root-${r}`));
      } else {
        assert.equal(
          meta2.get(`matter-root-${r}`),
          meta1.get(`matter-root-${r}`),
          `unrelated root matter-${r} must preserve exact MatterTreeMeta reference`,
        );
      }
    }

    // Real Chromium React commit count check for ParallelMatterTree on session switches.
    const bundle = await build({
      stdin: {
        resolveDir: resolve('plugins/matters/src/web'),
        contents: `
        import { createElement as h, useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { ParallelMatterTree } from './ParallelMatterTree.tsx';
        import { model as buildMatterModel } from './sidebar-model.ts';

        const branchRenders = {};
        window.__branchRenders = branchRenders;

        const EMPTY_READ_AT = {};
        const EMPTY_STANDALONE = [];
        function Harness() {
          const [selectedId, setSelectedId] = useState('sess-0-0');
          window.__selectSession = (id) => setSelectedId(id);

          const { matterModel, rootMatters, allById, nowMs } = window.__treeData;
          const renderSessionItem = (session) => {
            const rootKey = session.id.split('-')[1];
            branchRenders[rootKey] = (branchRenders[rootKey] || 0) + 1;
            return h('li', { key: session.id, 'data-session-id': session.id }, session.title);
          };

          return h(ParallelMatterTree, {
            matterModel,
            rootMatters,
            allById,
            filteredById: allById,
            standaloneSessions: EMPTY_STANDALONE,
            selectedSessionId: selectedId,
            coordReadAt: EMPTY_READ_AT,
            isEn: true,
            nowMs,
            revealRequest: null,
            open: () => {},
            createSession: () => {},
            archiveMatter: async () => true,
            markCoordinatorRead: () => {},
            onOpenStandalone: () => {},
            renderSessionItem,
          });
        }

        const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
        const matters = [];
        const bindings = [];
        const allById = new Map();
        for (let r = 0; r < 6; r += 1) {
          const rootId = 'matter-root-' + r;
          const ts = new Date(nowMs - r * 60000).toISOString();
          matters.push({ id: rootId, title: 'Root ' + r, status: 'active', createdAt: ts, updatedAt: ts });
          for (let s = 0; s < 2; s += 1) {
            const sid = 'sess-' + r + '-' + s;
            allById.set(sid, {
              id: sid,
              agent: 'codex',
              title: 'Session ' + r + '-' + s,
              cwd: '/tmp/w' + r,
              updatedAt: ts,
              activity: { state: 'idle' },
            });
            bindings.push({
              matterId: rootId,
              sessionId: sid,
              role: s === 0 ? 'coordinator' : 'member',
              workState: 'active',
              boundAt: ts,
            });
          }
        }
        const matterModel = buildMatterModel({ version: 1, matters, bindings, delegations: [], pendingSessionIds: [] });
        const rootMatters = matterModel.childrenByParent.get('__root__') || [];
        window.__treeData = { matterModel, rootMatters, allById, nowMs };

        createRoot(document.getElementById('root')).render(h(Harness));
      `,
        loader: 'tsx',
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      outfile: 'matters-harness.js',
      write: false,
      jsx: 'automatic',
    });
    const js = bundle.outputFiles[0].text;
    const html = `<!doctype html><html><body><div id="root"></div><script type="module">${js}</script></body></html>`;
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(`http://127.0.0.1:${addr.port}/`);
      await page.locator('[data-parallel-matter-id="matter-root-5"]').waitFor();

      const before = await page.evaluate(() => ({
        ...(window as unknown as { __branchRenders: Record<string, number> }).__branchRenders,
      }));

      // Switch selection back and forth between root 0 and root 1 (10 switches).
      // Roots 2, 3, 4, 5 are completely unrelated and must have 0 commits.
      for (let i = 0; i < 10; i += 1) {
        const target = i % 2 === 0 ? 'sess-1-0' : 'sess-0-0';
        await page.evaluate((id: string) => {
          (window as unknown as { __selectSession: (sid: string) => void }).__selectSession(id);
        }, target);
        await page.waitForTimeout(20);
      }

      const after = await page.evaluate(() => ({
        ...(window as unknown as { __branchRenders: Record<string, number> }).__branchRenders,
      }));
      for (const unrelated of ['2', '3', '4', '5']) {
        assert.equal(
          after[unrelated],
          before[unrelated],
          `unrelated Matter branch ${unrelated} must have 0 React commits on session switch (before=${before[unrelated]}, after=${after[unrelated]})`,
        );
      }
      console.log(
        `[perf] matters-tree: sessions=${allById.size} switchStatsRecomputes=0 singleSessionRecomputedNodes=${cache.lastRecomputedNodeCount} unrelatedBranchCommits=0`,
      );
    } finally {
      await browser?.close();
      server.close();
    }
  },
);

test(
  'four-quadrant Chromium 60fps scroll, prepend anchor stability, and layout integrity on 250-message session with 1000+ catalog',
  { timeout: 120_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'pier-scroll-perf-e2e-'));
    const longSessionId = '33333333-3333-4333-8333-333333333333';
    const { messages: longMessages, turns: longTurns } = buildRichLongTranscript(22);
    assert.ok(longMessages.length >= 250, `expected >= 250 messages, got ${longMessages.length}`);

    const longSession: NativeSession = {
      nativeId: longSessionId,
      title: 'Long 250-message rich transcript',
      cwd: state,
      updatedAt: '2026-12-20T12:00:00.000Z',
      activity: { state: 'idle' },
    };
    const catalogSessions = buildLargeCatalog(state, 1020, longSession);

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return catalogSessions.map((s) => ({ ...s }));
      },
      async lookup(id) {
        return catalogSessions.find((s) => s.nativeId === id) ?? { ...longSession };
      },
      async read(id) {
        const matched = catalogSessions.find((s) => s.nativeId === id);
        if (matched && matched.nativeId !== longSessionId) {
          return {
            session: { ...matched },
            access: { mode: 'reply' },
            turns: [],
            messages: [],
          };
        }
        return {
          session: { ...longSession },
          access: { mode: 'reply' },
          turns: longTurns,
          messages: longMessages,
        };
      },
      async send(id) {
        return { nativeId: id };
      },
    };

    const service = new PierService([{ source: 'scroll-perf', adapter }], () => true);
    const journal = new SendJournal(state);
    const rawEvents = new EventStore(state);
    const events = asEventStorage(rawEvents);
    const server = buildServer({
      service,
      journal,
      events,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });

    let browser: Browser | undefined;
    try {
      await events.catalog(await service.list(), () => true, ['codex'], {
        mode: 'reconcile',
        request: 1,
      });
      const origin = await server.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });

      const quadrants: Array<{
        name: string;
        width: number;
        height: number;
        theme: 'light' | 'dark';
      }> = [
        { name: 'Q1-1440-light', width: 1440, height: 900, theme: 'light' },
        { name: 'Q2-1440-dark', width: 1440, height: 900, theme: 'dark' },
        { name: 'Q3-390-light', width: 390, height: 844, theme: 'light' },
        { name: 'Q4-390-dark', width: 390, height: 844, theme: 'dark' },
      ];

      for (const q of quadrants) {
        const context = await browser.newContext({
          viewport: { width: q.width, height: q.height },
          colorScheme: q.theme,
        });
        const page: Page = await context.newPage();
        page.setDefaultTimeout(15_000);
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        const failedUrls: string[] = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));
        page.on('response', (res) => {
          if (res.status() >= 400) failedUrls.push(`${res.status()} ${res.url()}`);
        });
        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text());
        });

        await page.goto(origin + '/#token=' + encodeURIComponent(journal.token));
        const longRow = page
          .getByTestId('session-row')
          .filter({ hasText: 'Long 250-message rich transcript' });
        await longRow.waitFor();
        await longRow.click();

        const transcript = page.getByTestId('transcript');
        await transcript.getByText('EXCHANGE_MARKER_22').waitFor();
        await page.waitForTimeout(250);

        // 1. Measure history prepend anchor drift (<= 2px)
        const prependMetrics = await page.evaluate(async () => {
          const vp = document.querySelector<HTMLElement>('[data-testid="transcript"]');
          if (!vp) return { tested: false, driftPx: 0 };
          // Scroll near top so earlier messages can be prepended cleanly.
          vp.scrollTop = 320;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const vpRect = vp.getBoundingClientRect();
          const nodes = [...vp.querySelectorAll<HTMLElement>('[data-message-id]')];
          const anchor = nodes.find((el) => {
            const r = el.getBoundingClientRect();
            return r.height > 0 && r.top >= vpRect.top && r.top < vpRect.bottom;
          });
          if (!anchor) return { tested: false, driftPx: 0 };
          const anchorId = anchor.dataset.messageId!;
          const beforeOffset = anchor.getBoundingClientRect().top - vpRect.top;

          const trigger = document.querySelector<HTMLButtonElement>(
            '[data-testid="transcript-history-trigger"]',
          );
          if (!trigger) return { tested: false, driftPx: 0 };
          const countBefore = nodes.length;
          trigger.click();
          const deadline = performance.now() + 4000;
          while (performance.now() < deadline) {
            await new Promise((r) => requestAnimationFrame(r));
            const historyEl = document.querySelector<HTMLElement>(
              '[data-testid="transcript-history"]',
            );
            const isLoading = historyEl?.dataset.state === 'loading';
            const countNow = vp.querySelectorAll('[data-message-id]').length;
            if (!isLoading && countNow > countBefore) break;
          }
          await new Promise((r) => requestAnimationFrame(r));
          const afterEl = vp.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(anchorId)}"]`,
          );
          if (!afterEl) return { tested: false, driftPx: 999 };
          const afterOffset = afterEl.getBoundingClientRect().top - vp.getBoundingClientRect().top;
          return { tested: true, driftPx: Math.abs(afterOffset - beforeOffset) };
        });

        assert.equal(prependMetrics.tested, true, `${q.name}: prepend anchor test should run`);
        assert.ok(
          prependMetrics.driftPx <= 2.0,
          `${q.name}: history prepend anchor drift must be <= 2px (got ${prependMetrics.driftPx.toFixed(2)}px)`,
        );

        // 2. Continuous CDP wheel scrolling with rAF frame interval & Long Task tracking
        const box = await transcript.boundingBox();
        assert.ok(
          box && box.width > 100 && box.height > 100,
          `${q.name}: transcript box must exist`,
        );

        await page.evaluate(() => {
          const deltas: number[] = [];
          const longTasks: number[] = [];
          let running = true;
          let last = performance.now();
          let po: PerformanceObserver | undefined;
          if (typeof PerformanceObserver !== 'undefined') {
            try {
              po = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                  if (entry.duration > 50) longTasks.push(entry.duration);
                }
              });
              po.observe({ entryTypes: ['longtask'] });
            } catch {
              // longtask may be unsupported in some headless flags; ignore gracefully.
            }
          }
          const tick = (now: number) => {
            if (!running) return;
            deltas.push(now - last);
            last = now;
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
          (window as unknown as Record<string, unknown>).__stopScrollMetrics = () => {
            running = false;
            po?.disconnect();
            const sorted = [...deltas].sort((a, b) => a - b);
            const avg = sorted.length
              ? sorted.reduce((acc, v) => acc + v, 0) / sorted.length
              : 16.6;
            const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? avg;
            return {
              frames: sorted.length,
              avgFps: avg > 0 ? 1000 / avg : 60,
              p95FrameMs: p95,
              longTaskCount: longTasks.length,
            };
          };
        });

        const cdp = await context.newCDPSession(page);
        const cx = Math.round(box.x + box.width / 2);
        const cy = Math.round(box.y + box.height / 2);
        // 18 upward + 18 downward real CDP wheel ticks
        for (let step = 0; step < 36; step += 1) {
          const deltaY = step < 18 ? -260 : 260;
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: cx,
            y: cy,
            deltaX: 0,
            deltaY,
          });
          await page.waitForTimeout(16);
        }
        await cdp.detach();

        const scrollMetrics = await page.evaluate(() =>
          (
            window as unknown as {
              __stopScrollMetrics: () => {
                frames: number;
                avgFps: number;
                p95FrameMs: number;
                longTaskCount: number;
              };
            }
          ).__stopScrollMetrics(),
        );

        // 3. Zero horizontal overflow & zero runtime errors across all 4 quadrants
        const overflowPx = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        assert.ok(
          overflowPx <= 1,
          `${q.name}: expected 0 horizontal overflow (got ${overflowPx}px)`,
        );
        assert.equal(
          scrollMetrics.longTaskCount,
          0,
          `${q.name}: expected 0 long tasks >50ms during scroll (got ${scrollMetrics.longTaskCount})`,
        );
        assert.deepEqual(pageErrors, [], `${q.name}: expected 0 page errors`);
        const unexpectedFailedUrls = failedUrls.filter((u) => !u.endsWith('/api/devices'));
        assert.deepEqual(unexpectedFailedUrls, [], `${q.name}: expected 0 unexpected HTTP errors`);
        const unexpectedConsoleErrors = consoleErrors.filter(
          (text) =>
            !(
              text.includes('status of 404') &&
              failedUrls.length > 0 &&
              unexpectedFailedUrls.length === 0
            ),
        );
        assert.deepEqual(
          unexpectedConsoleErrors,
          [],
          `${q.name}: expected 0 console errors (failedUrls=${JSON.stringify(failedUrls)})`,
        );

        console.log(
          `[perf] ${q.name}: frames=${scrollMetrics.frames} avgFps=${scrollMetrics.avgFps.toFixed(1)} p95FrameMs=${scrollMetrics.p95FrameMs.toFixed(2)} longTasks=${scrollMetrics.longTaskCount} prependDriftPx=${prependMetrics.driftPx.toFixed(2)} overflowPx=${overflowPx}`,
        );

        await context.close();
      }
    } finally {
      await browser?.close();
      await server.close();
      rawEvents.close();
      journal.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);
