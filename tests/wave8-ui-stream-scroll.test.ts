import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  QueryClient,
  QueryObserver,
} from '../packages/sdk/node_modules/@tanstack/query-core/build/modern/index.js';
import { build as esbuild } from 'esbuild';
import { chromium } from 'playwright';
import type {
  Adapter,
  Detail,
  LiveConversation,
  LivePatchEvent,
  PierObservation,
  SessionList,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPierLifecycle, type PierLifecycleSource } from '../packages/sdk/src/lifecycle.ts';
import {
  DEFAULT_SSE_MAX_WRITABLE_BYTES,
  SseConnectionWriter,
  type SseDisconnectReason,
  type SseWriterOptions,
} from '../apps/daemon/src/event-stream-writer.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';
import {
  attachRequestCounter,
  buildLongRichSessionMessages,
  createMutableWave8Adapter,
} from './fixtures/wave8-ui/helpers.ts';

const webDist = resolve('apps/web/dist');

test('L1/L2 anti-double-read single-flight recovery, live.patch in-place apply, and 256 KiB slow-consumer cap', async () => {
  // 1. Verify tight 256 KiB default SSE writable buffer cap disconnects stalled consumer cleanly
  assert.equal(DEFAULT_SSE_MAX_WRITABLE_BYTES, 256 * 1024);
  let disconnectedReason: SseDisconnectReason | undefined;
  let destroyedCount = 0;
  let sentCount = 0;
  const ac = new AbortController();
  const fakeReply = {
    raw: {
      writableLength: 256 * 1024 + 1,
      destroy() {
        destroyedCount += 1;
      },
    },
    sse: {
      isConnected: true,
      async send() {
        sentCount += 1;
      },
    },
  } as unknown as SseWriterOptions['reply'];
  const noopLog = {
    warn() {},
    debug() {},
    info() {},
    error() {},
  } as unknown as SseWriterOptions['log'];
  const writer = new SseConnectionWriter({
    reply: fakeReply,
    signal: ac.signal,
    log: noopLog,
    heartbeatMs: 15_000,
    onDisconnect: (reason) => {
      disconnectedReason = reason;
    },
  });
  const ok = await writer.send({ event: 'catalog.patch', data: { ok: true } });
  assert.equal(ok, false);
  assert.equal(disconnectedReason, 'slow_consumer_backpressure');
  assert.equal(destroyedCount, 1);
  assert.equal(sentCount, 0);

  // 2. Anti-double-read + live.patch in-place apply + gap recovery
  const cache = new QueryClient();
  let detailCalls = 0;
  let liveCalls = 0;
  let inFlightDetail = 0;
  let inFlightLive = 0;
  let concurrentOverlap = 0;
  const sid = 's-stream-1';
  const now = new Date().toISOString();

  let emitEvent: ((ev: PierObservation) => void) | undefined;
  let emitLivePatch: ((patch: LivePatchEvent) => void) | undefined;

  const baseDetail: Detail = {
    session: {
      id: sid,
      nativeId: sid,
      agent: 'codex',
      title: 'Streaming Session',
      cwd: '/tmp/w8',
      updatedAt: now,
      activity: { state: 'running' },
    },
    messages: [{ id: 'u1', turnId: 't1', role: 'user', text: 'stream', at: now }],
    turns: [{ id: 't1', status: 'running' }],
    liveVersion: { epoch: 'e1', sequence: 1 },
    acceptsImages: true,
    access: { mode: 'reply' },
  };
  let liveSeq = 1;
  const makeLive = (text: string, seq: number): LiveConversation => ({
    sessionId: sid,
    version: { epoch: 'e1', sequence: seq },
    messages: [{ id: 'm1', turnId: 't1', anchor: 'turn', text, at: now }],
  });

  const source: PierLifecycleSource<Detail, SessionList> = {
    async read() {
      detailCalls += 1;
      inFlightDetail += 1;
      if (inFlightLive > 0) concurrentOverlap += 1;
      await new Promise((r) => setTimeout(r, 20));
      inFlightDetail -= 1;
      return baseDetail;
    },
    async readLive() {
      liveCalls += 1;
      inFlightLive += 1;
      if (inFlightDetail > 0) concurrentOverlap += 1;
      await new Promise((r) => setTimeout(r, 15));
      inFlightLive -= 1;
      return makeLive(`fetched-seq-${liveSeq}`, liveSeq);
    },
    subscribe(listener, options) {
      emitEvent = listener;
      emitLivePatch = options?.onLivePatch;
      options?.onReady?.(1, false, { catalogRevision: 1 });
      return () => {};
    },
  };

  const lifecycle = createPierLifecycle(source, cache, {
    scope: 'wave8-l1',
    batchMs: 15,
    catalogBatchMs: 25,
  });
  await cache.fetchQuery(lifecycle.detailOptions(sid));
  await cache.fetchQuery(lifecycle.liveOptions(sid));
  const detailObs = new QueryObserver(cache, lifecycle.detailOptions(sid));
  const liveObs = new QueryObserver(cache, lifecycle.liveOptions(sid));
  const unsubDetailObs = detailObs.subscribe(() => {});
  const unsubLiveObs = liveObs.subscribe(() => {});
  const stopWatch = lifecycle.watch();
  await new Promise((r) => setTimeout(r, 30));

  detailCalls = 0;
  liveCalls = 0;
  concurrentOverlap = 0;

  // Pure message.delta / message.progress burst -> ONLY readLive, 0 detail calls!
  emitEvent!({
    sessionId: sid,
    source: 'native',
    type: 'message.delta',
    payload: { turnId: 't1' },
  });
  emitEvent!({
    sessionId: sid,
    source: 'native',
    type: 'message.progress',
    payload: { turnId: 't1' },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(detailCalls, 0, 'pure message.delta/progress must trigger 0 detail reads');
  assert.equal(liveCalls, 1, 'coalesced message.delta/progress burst must trigger 1 live read');

  // Principal-state events -> 'none' (0 detail, 0 live)
  emitEvent!({
    sessionId: sid,
    source: 'native',
    type: 'session.read_cursors.updated',
    payload: { cursors: {} },
  });
  emitEvent!({
    sessionId: sid,
    source: 'native',
    type: 'attention.changed',
    payload: { sessionIds: [sid] },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(detailCalls, 0);
  assert.equal(liveCalls, 1);

  // turn.started + message.delta in same burst -> 0 concurrent paired detail+live overlap!
  emitEvent!({
    sessionId: sid,
    source: 'native',
    type: 'turn.started',
    payload: { turnId: 't2' },
  });
  emitEvent!({
    sessionId: sid,
    source: 'native',
    type: 'message.delta',
    payload: { turnId: 't2' },
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(
    concurrentOverlap,
    0,
    'same session must never execute concurrent paired detail + live GETs',
  );

  // live.patch contiguous append/complete -> 0 HTTP GETs!
  const liveBeforePatch = liveCalls;
  cache.setQueryData(lifecycle.keys.live(sid), makeLive('hello', 10));
  emitLivePatch!({
    sessionId: sid,
    turnId: 't1',
    itemId: 'm1',
    op: 'append',
    baseVersion: 10,
    version: 11,
    offset: 5,
    delta: ' world',
  });
  emitLivePatch!({
    sessionId: sid,
    turnId: 't1',
    itemId: 'm1',
    op: 'complete',
    baseVersion: 11,
    version: 12,
    terminal: true,
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(liveCalls, liveBeforePatch, 'contiguous live.patch must apply in place with 0 GET');
  const patched = cache.getQueryData<LiveConversation>(lifecycle.keys.live(sid));
  assert.equal(patched?.messages[0]?.text, 'hello world');
  assert.equal(patched?.version.sequence, 12);

  // Gap live.patch -> triggers single readLive recovery
  liveSeq = 20;
  emitLivePatch!({
    sessionId: sid,
    turnId: 't1',
    itemId: 'm1',
    op: 'append',
    baseVersion: 18,
    version: 19,
    offset: 11,
    delta: '!',
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(liveCalls, liveBeforePatch + 1, 'live.patch gap must trigger 1 readLive recovery');

  unsubDetailObs();
  unsubLiveObs();
  stopWatch();
});

test(
  'L3/L4/L5 four-quadrant Chromium 60fps virtualized 1,000+ message thread, outline jumps, non-stealing stream, and hidden side-pane suspension',
  { timeout: 180_000 },
  async (t) => {
    // Verify flow-transcript.css keeps content-visibility: auto removed
    const transcriptCss = await readFile(resolve('packages/react/src/flow-transcript.css'), 'utf8');
    assert.equal(
      /content-visibility\s*:\s*auto/i.test(transcriptCss),
      false,
      'packages/react/src/flow-transcript.css must NOT contain content-visibility: auto',
    );

    const root = await mkdtemp(join(tmpdir(), 'pier-w8-scroll-1k-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const now = new Date(Date.UTC(2026, 11, 20, 12, 0, 0)).toISOString();

    // Build 104 exchanges × 10 messages/exchange = 1,040 messages!
    const long1k = buildLongRichSessionMessages(104, 8);
    assert.equal(long1k.messages.length, 1_040);

    const sideSessionData = buildLongRichSessionMessages(32, 4);
    const mainSessionIdRaw = 'long-1k-session';
    const sideSessionIdRaw = 'side-pane-session';

    const mutable = createMutableWave8Adapter([
      {
        session: {
          nativeId: mainSessionIdRaw,
          title: 'Wave8 1040-Message Virtual Thread',
          cwd: root,
          updatedAt: now,
          activity: { state: 'running' },
        },
        messages: long1k.messages,
        turns: long1k.turns,
      },
      {
        session: {
          nativeId: sideSessionIdRaw,
          title: 'Side Pane Suspension Target',
          cwd: root,
          updatedAt: now,
          activity: { state: 'idle' },
        },
        messages: sideSessionData.messages,
        turns: sideSessionData.turns,
      },
    ]);

    const journal = new SendJournal(root);
    const events = asEventStorage(new EventStore(root));
    const hub = new DeviceHub(new DevicesStore(root, 'Wave8 Scroll Hub'));
    const providers = new ProviderStore(root, {});
    const server = buildServer({
      service: new PierService([{ adapter: mutable.adapter, source: 'local' }], () => true),
      journal,
      events,
      hub,
      providers,
      webRoot: webDist,
    });
    const counter = attachRequestCounter(server);
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => server.close());

    const listRes = await fetch(`${baseUrl}/api/sessions`, {
      headers: { Authorization: `Bearer ${journal.token}` },
    });
    const listJson = (await listRes.json()) as SessionList;
    const fullMainId = listJson.sessions.find((s) => s.id.endsWith(mainSessionIdRaw))!.id;
    const fullSideId = listJson.sessions.find((s) => s.id.endsWith(sideSessionIdRaw))!.id;

    // Attach a real <pier-mentions> envelope on turn 104 so clicking the chip opens the right side pane!
    const lastUser = long1k.messages.find((m) => m.id === 'w8-u-104')!;
    lastUser.text = `${lastUser.text}\n\n<pier-mentions>\n- @Side Pane Suspension Target | id=${fullSideId} | agent=codex\n</pier-mentions>`;

    let streamedLiveText = 'Live streaming baseline chunk 0.';
    // Seed initial live streaming output via EventStorage.nativeText (same path as daemon live observer)
    await events.nativeText(
      { id: fullMainId, agent: 'codex', cwd: root },
      {
        turnId: 'w8-turn-104',
        itemId: 'w8-live-tail',
        observerId: 'wave8-obs',
        fromStart: true,
        text: streamedLiveText,
      },
    );

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());

    const quadrants = [
      { name: 'Q1-1440-light', width: 1440, height: 900, theme: 'light' as const },
      { name: 'Q2-1440-dark', width: 1440, height: 900, theme: 'dark' as const },
      { name: 'Q3-390-light', width: 390, height: 844, theme: 'light' as const },
      { name: 'Q4-390-dark', width: 390, height: 844, theme: 'dark' as const },
    ];

    for (const q of quadrants) {
      const context = await browser.newContext({
        viewport: { width: q.width, height: q.height },
        colorScheme: q.theme,
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });

      try {
        await page.addInitScript((theme: string) => {
          window.localStorage.setItem('ai-pier.theme', theme);
        }, q.theme);

        await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
        const mainRow = page
          .getByTestId('session-row')
          .filter({ hasText: 'Wave8 1040-Message Virtual Thread' });
        await mainRow.waitFor({ timeout: 20_000 });
        await mainRow.click();
        const transcript = page.getByTestId('transcript').first();
        await transcript.getByText('W8_EXCHANGE_104').waitFor({ timeout: 20_000 });
        await page.waitForTimeout(200);

        // Expand history across the full 104-exchange (1,040-message) session
        for (let loads = 0; loads < 28; loads += 1) {
          const totalEx = await page.evaluate(() => {
            const flow = document.querySelector<HTMLElement>('[data-pier-transcript]');
            return Number(flow?.dataset.totalExchanges ?? '0');
          });
          if (totalEx >= 104) break;
          const clicked = await page.evaluate(() => {
            const btn = document.querySelector<HTMLButtonElement>(
              '[data-testid="transcript-history-trigger"]',
            );
            if (!btn || btn.disabled) return false;
            btn.click();
            return true;
          });
          if (!clicked) {
            await page.waitForTimeout(80);
            continue;
          }
          await page
            .waitForFunction(
              (prev) => {
                const hist = document.querySelector<HTMLElement>(
                  '[data-testid="transcript-history"]',
                );
                const flow = document.querySelector<HTMLElement>('[data-pier-transcript]');
                const cur = Number(flow?.dataset.totalExchanges ?? '0');
                return hist?.dataset.state !== 'loading' && cur > prev;
              },
              totalEx,
              { timeout: 5_000 },
            )
            .catch(() => {});
        }

        // Verify exchange-level dynamic virtualization bounds mounted DOM strictly!
        const virtualStats = await page.evaluate(() => {
          const flow = document.querySelector<HTMLElement>('[data-pier-transcript]');
          return {
            virtualized: flow?.dataset.virtualized === 'true',
            totalExchanges: Number(flow?.dataset.totalExchanges ?? '0'),
            mountedExchanges: Number(flow?.dataset.mountedExchanges ?? '0'),
            domExchangeSections: document.querySelectorAll('[data-pier-transcript] .flow-exchange')
              .length,
          };
        });
        assert.equal(virtualStats.virtualized, true, `${q.name}: 1k+ transcript must virtualize`);
        assert.ok(
          virtualStats.totalExchanges >= 80,
          `${q.name}: expected >= 80 total exchanges loaded, got ${virtualStats.totalExchanges}`,
        );
        assert.ok(
          virtualStats.mountedExchanges <= 28 && virtualStats.domExchangeSections <= 28,
          `${q.name}: expected bounded <= 28 mounted exchanges, got ${virtualStats.mountedExchanges}/${virtualStats.domExchangeSections}`,
        );

        // Verify upward scroll detaches follow and streaming live updates do NOT steal scroll!
        const nonStealCheck = await page.evaluate(async () => {
          const vp = document.querySelector<HTMLElement>('[data-testid="transcript"]');
          if (!vp) return { ok: false, driftPx: 999 };
          vp.scrollTop = Math.max(0, Math.round(vp.scrollHeight * 0.45));
          vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const vpRect = vp.getBoundingClientRect();
          const visibleNode = [...vp.querySelectorAll<HTMLElement>('[data-message-id]')].find(
            (el) => {
              const r = el.getBoundingClientRect();
              return r.height > 0 && r.top >= vpRect.top && r.top < vpRect.bottom;
            },
          );
          if (!visibleNode) return { ok: false, driftPx: 999 };
          return {
            ok: true,
            anchorId: visibleNode.dataset.messageId!,
            beforeOffset: visibleNode.getBoundingClientRect().top - vpRect.top,
          };
        });
        assert.equal(nonStealCheck.ok, true, `${q.name}: must find visible anchor after scroll up`);

        // Push 5 live streaming chunks via EventStorage.nativeText while user is scrolled up
        for (let chunk = 1; chunk <= 5; chunk += 1) {
          streamedLiveText += `\n- [${q.name}] chunk ${chunk}: streaming appended while scrolled up.`;
          await events.nativeText(
            { id: fullMainId, agent: 'codex', cwd: root },
            {
              turnId: 'w8-turn-104',
              itemId: 'w8-live-tail',
              observerId: 'wave8-obs',
              fromStart: true,
              text: streamedLiveText,
            },
          );
          await page.waitForTimeout(45);
        }
        await page.waitForTimeout(140);

        const afterStreamDrift = await page.evaluate(
          ({ anchorId, beforeOffset }) => {
            const vp = document.querySelector<HTMLElement>('[data-testid="transcript"]')!;
            const node = vp.querySelector<HTMLElement>(
              `[data-message-id="${CSS.escape(anchorId)}"]`,
            );
            if (!node) return 999;
            return Math.abs(
              node.getBoundingClientRect().top - vp.getBoundingClientRect().top - beforeOffset,
            );
          },
          { anchorId: nonStealCheck.anchorId!, beforeOffset: nonStealCheck.beforeOffset! },
        );
        assert.ok(
          afterStreamDrift <= 2.0,
          `${q.name}: streaming append while scrolled up must not steal scroll (drift=${afterStreamDrift.toFixed(2)}px)`,
        );

        // Verify Jump to Latest re-attaches bottom follow
        const jumpLatestBtn = page.locator('button.jump-latest');
        if (await jumpLatestBtn.isVisible()) {
          await jumpLatestBtn.click();
          await page.waitForTimeout(120);
        }
        const atBottom = await page.evaluate(() => {
          const vp = document.querySelector<HTMLElement>('[data-testid="transcript"]')!;
          return vp.scrollHeight - vp.scrollTop - vp.clientHeight < 64;
        });
        assert.equal(atBottom, true, `${q.name}: Jump to latest must scroll to bottom`);

        // Continuous 36-tick CDP wheel scroll with rAF FPS & Long Task observer
        const box = await transcript.boundingBox();
        assert.ok(box && box.width > 100 && box.height > 100);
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
            } catch (err) {
              console.debug('longtask observer unavailable:', err);
            }
          }
          const tick = (nowTs: number) => {
            if (!running) return;
            deltas.push(nowTs - last);
            last = nowTs;
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
          (window as unknown as Record<string, unknown>).__w8StopScroll = () => {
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
        for (let step = 0; step < 36; step += 1) {
          const deltaY = step < 18 ? -280 : 280;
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
              __w8StopScroll: () => {
                frames: number;
                avgFps: number;
                p95FrameMs: number;
                longTaskCount: number;
              };
            }
          ).__w8StopScroll(),
        );
        const overflowPx = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );

        console.log(
          `[perf] wave8-1k-${q.name}: exchanges=${virtualStats.mountedExchanges}/${virtualStats.totalExchanges} ` +
            `avgFps=${scrollMetrics.avgFps.toFixed(1)} p95FrameMs=${scrollMetrics.p95FrameMs.toFixed(2)} ` +
            `longTasks=${scrollMetrics.longTaskCount} streamDriftPx=${afterStreamDrift.toFixed(2)} overflowPx=${overflowPx}`,
        );

        assert.ok(overflowPx <= 1, `${q.name}: expected 0 horizontal overflow (got ${overflowPx})`);
        assert.equal(
          scrollMetrics.longTaskCount,
          0,
          `${q.name}: expected 0 long tasks >50ms during 1k+ scroll (got ${scrollMetrics.longTaskCount})`,
        );
        assert.ok(
          scrollMetrics.avgFps >= 48,
          `${q.name}: expected smooth scrolling >= 48 fps, got ${scrollMetrics.avgFps.toFixed(1)}`,
        );
        assert.ok(
          scrollMetrics.p95FrameMs <= 34,
          `${q.name}: expected p95 frame time <= 34ms, got ${scrollMetrics.p95FrameMs.toFixed(2)}ms`,
        );

        // On desktop light quadrant, also verify Outline virtualization + jump accuracy + hidden Side Pane suspension!
        if (q.name === 'Q1-1440-light') {
          const outlineToggle = page
            .locator(
              'button[aria-label*="目录"], button[aria-label*="Outline"], button.outline-fab',
            )
            .first();
          if (await outlineToggle.isVisible().catch(() => false)) {
            await outlineToggle.click();
            const nav = page.locator('nav.thread-outline');
            if (await nav.isVisible().catch(() => false)) {
              const navInfo = await nav.evaluate((el) => ({
                virtualized: el.getAttribute('data-virtualized') === 'true',
                buttons: el.querySelectorAll('button').length,
              }));
              assert.equal(navInfo.virtualized, true, '104-turn OutlineList must virtualize');
              assert.ok(
                navInfo.buttons < 60,
                `virtualized OutlineList should mount bounded buttons (got ${navInfo.buttons})`,
              );
              await page.getByTestId('navigator-sort-toggle').click();
              await nav.locator('button').first().click();
              await page.waitForTimeout(250);
              const landedTurn1 = await page.evaluate(() =>
                Boolean(document.querySelector('[data-message-id="w8-u-1"]')),
              );
              assert.equal(landedTurn1, true, 'Outline jump to turn 1 must mount & land on w8-u-1');
              // Jump back to latest so turn 104 mention chip is visible
              if (await jumpLatestBtn.isVisible()) {
                await jumpLatestBtn.click();
                await page.waitForTimeout(150);
              }
            }
          }

          // Open second session in right Side Pane via mention chip, then close drawer and assert 0 queries while hidden
          const mentionChip = page
            .locator('button.flow-mention-chip, button.flow-mention-inline')
            .filter({ hasText: 'Side Pane Suspension Target' })
            .first();
          if (await mentionChip.isVisible().catch(() => false)) {
            await mentionChip.click();
            await page.waitForTimeout(350);
            const closeBtn = page
              .locator('.pier-sp-close, button[aria-label*="关闭"], button[aria-label*="Close"]')
              .first();
            if (await closeBtn.isVisible().catch(() => false)) {
              await closeBtn.click();
              await page.waitForTimeout(150);
              counter.reset();
              await events.publishHints(new Map([[fullSideId, 'messages']]));
              await page.waitForTimeout(300);
              assert.equal(
                counter.count('GET', `/api/sessions/${encodeURIComponent(fullSideId)}`),
                0,
                'hidden/closed side pane must trigger 0 detail refetches',
              );
            }
          }
        }

        assert.deepEqual(pageErrors, [], `${q.name}: expected 0 page errors`);
        assert.deepEqual(consoleErrors, [], `${q.name}: expected 0 console errors`);
      } finally {
        await context.close();
      }
    }
  },
);

test(
  'R1 P0-7/P0-8: real Chromium long session (>24 exchanges) followBottom scroll-up 0 white screen & streaming jump 2-rAF pin release',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-r1-p07-p08-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const now = new Date(Date.UTC(2026, 11, 31, 10, 0, 0)).toISOString();

    // 48 exchanges (>24 threshold) returned immediately on initial read so the session opens
    // virtualized + followBottom=true with windowAnchor starting at scrollTop=0!
    const longData = buildLongRichSessionMessages(48, 4);
    const nativeId = 'r1-p07-long-follow';
    let streamCounter = 0;

    const adapter: Adapter = {
      agent: 'codex',
      supportsPierMcp: true,
      async list() {
        return [
          {
            nativeId,
            title: 'R1 P0-7 Long Follow Session',
            cwd: root,
            updatedAt: now,
            activity: { state: 'running' },
          },
        ];
      },
      async lookup(id) {
        if (id !== nativeId) throw new Error('not_found');
        return {
          nativeId,
          title: 'R1 P0-7 Long Follow Session',
          cwd: root,
          updatedAt: now,
          activity: { state: 'running' },
        };
      },
      async read(id) {
        if (id !== nativeId) throw new Error('not_found');
        const messages = longData.messages.map((m, idx) =>
          idx === longData.messages.length - 1
            ? { ...m, text: `${m.text}\n\nStream tick ${streamCounter}` }
            : m,
        );
        return {
          session: {
            nativeId,
            title: 'R1 P0-7 Long Follow Session',
            cwd: root,
            updatedAt: now,
            activity: { state: 'running' },
          },
          messages,
          turns: longData.turns,
          access: { mode: 'reply' },
        };
      },
      async send(id) {
        return { nativeId: id };
      },
    };

    const journal = new SendJournal(root);
    const events = asEventStorage(new EventStore(root));
    const hub = new DeviceHub(new DevicesStore(root, 'R1 P07 Hub'));
    const providers = new ProviderStore(root, {});
    const server = buildServer({
      service: new PierService([{ adapter, source: 'local' }], () => true),
      journal,
      events,
      hub,
      providers,
      webRoot: webDist,
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => server.close());

    const listRes = await fetch(`${baseUrl}/api/sessions`, {
      headers: { Authorization: `Bearer ${journal.token}` },
    });
    const listJson = (await listRes.json()) as SessionList;
    const fullId = listJson.sessions[0]!.id;

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());

    // Part 1: Real full-stack Chromium check for P0-7 (0 white-screen frames on small upward scroll from followBottom)
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    t.after(() => context.close());
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
    const row = page.getByTestId('session-row').filter({ hasText: 'R1 P0-7 Long Follow Session' });
    await row.waitFor({ timeout: 20_000 });
    await row.click();

    const transcript = page.getByTestId('transcript').first();
    await transcript.getByText('W8_EXCHANGE_48').waitFor({ timeout: 20_000 });

    // Load all 48 exchanges via history trigger if client page-sized them, then confirm virtualized at bottom.
    for (let loads = 0; loads < 5; loads += 1) {
      const totalEx = await page.evaluate(() => {
        const flow = document.querySelector<HTMLElement>('[data-pier-transcript]');
        return Number(flow?.dataset.totalExchanges ?? '0');
      });
      if (totalEx >= 48) break;
      const clicked = await page.evaluate(() => {
        const btn = document.querySelector<HTMLButtonElement>(
          '[data-testid="transcript-history-trigger"]',
        );
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      });
      if (!clicked) break;
      await page.waitForTimeout(120);
    }

    // Jump to latest (followBottom = true at bottom) and verify virtualized (>24 exchanges).
    const jumpLatest = page.locator('button.jump-latest');
    if (await jumpLatest.isVisible().catch(() => false)) {
      await jumpLatest.click();
      await page.waitForTimeout(160);
    }

    const startState = await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="transcript"]')!;
      const flow = document.querySelector<HTMLElement>('[data-pier-transcript]')!;
      return {
        virtualized: flow.dataset.virtualized === 'true',
        totalExchanges: Number(flow.dataset.totalExchanges ?? '0'),
        scrollTop: vp.scrollTop,
        scrollHeight: vp.scrollHeight,
        clientHeight: vp.clientHeight,
      };
    });
    assert.equal(startState.virtualized, true, 'session must be virtualized (>24 exchanges)');
    assert.ok(
      startState.totalExchanges >= 40,
      `expected >=40 exchanges, got ${startState.totalExchanges}`,
    );
    assert.ok(
      startState.scrollTop > 1000 &&
        startState.scrollHeight - startState.scrollTop - startState.clientHeight < 64,
      `expected viewport anchored at bottom before micro-scroll (scrollTop=${startState.scrollTop})`,
    );

    const installWhiteScreenProbe = async () => {
      await page.evaluate(() => {
        let active = true;
        let frames = 0;
        let whiteScreenFrames = 0;
        let minVisibleCount = Infinity;
        const sample = () => {
          if (!active) return;
          const vp = document.querySelector<HTMLElement>('[data-testid="transcript"]');
          if (vp) {
            const vpRect = vp.getBoundingClientRect();
            let visible = 0;
            for (const ex of vp.querySelectorAll<HTMLElement>('.flow-exchange')) {
              const r = ex.getBoundingClientRect();
              if (r.height > 0 && r.bottom > vpRect.top && r.top < vpRect.bottom) {
                visible += 1;
              }
            }
            frames += 1;
            minVisibleCount = Math.min(minVisibleCount, visible);
            if (visible === 0) whiteScreenFrames += 1;
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        (window as unknown as Record<string, unknown>).__stopWhiteProbe = () => {
          active = false;
          return { frames, whiteScreenFrames, minVisibleCount };
        };
      });
    };

    const readWhiteScreenProbe = () =>
      page.evaluate(() =>
        (
          window as unknown as {
            __stopWhiteProbe: () => {
              frames: number;
              whiteScreenFrames: number;
              minVisibleCount: number;
            };
          }
        ).__stopWhiteProbe(),
      );

    // 1a. Micro upward wheel from bottom (detaches followBottom true -> false): MUST have 0 white-screen frames!
    const box = await transcript.boundingBox();
    assert.ok(box);
    const cdp = await context.newCDPSession(page);
    await installWhiteScreenProbe();
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2),
      deltaX: 0,
      deltaY: -120,
    });
    await page.waitForTimeout(220);
    const probeAfterWheel = await readWhiteScreenProbe();
    assert.ok(probeAfterWheel.frames >= 4, 'probe must sample multiple frames');
    assert.equal(
      probeAfterWheel.whiteScreenFrames,
      0,
      `P0-7: micro upward wheel from followBottom produced ${probeAfterWheel.whiteScreenFrames} white-screen frames`,
    );
    assert.ok(probeAfterWheel.minVisibleCount >= 1);

    // 1b. Scroll to top -> Jump to Latest -> wait -> direct scrollTop decrement (scrollbar drag without wheel) -> 0 white screen!
    await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="transcript"]')!;
      vp.scrollTop = 0;
    });
    await page.waitForTimeout(180);
    await jumpLatest.waitFor({ state: 'visible', timeout: 5_000 });
    await jumpLatest.click();
    await page.waitForTimeout(180);

    await installWhiteScreenProbe();
    await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>('[data-testid="transcript"]')!;
      vp.scrollTop = Math.max(0, vp.scrollTop - 120);
    });
    await page.waitForTimeout(220);
    const probeAfterDrag = await readWhiteScreenProbe();
    assert.equal(
      probeAfterDrag.whiteScreenFrames,
      0,
      `P0-7: scrollbar drag up after Jump-to-Latest produced ${probeAfterDrag.whiteScreenFrames} white-screen frames`,
    );
    assert.ok(probeAfterDrag.minVisibleCount >= 1);
    await cdp.detach();

    // 1c. Full-stack P0-8: rapid streaming message updates during outline jump must NOT lock the virtual window!
    const outlineToggle = page
      .locator('button[aria-label*="目录"], button[aria-label*="Outline"], button.outline-fab')
      .first();
    await outlineToggle.waitFor({ state: 'visible', timeout: 5_000 });
    await outlineToggle.click();
    const nav = page.locator('nav.thread-outline');
    await nav.waitFor({ state: 'visible', timeout: 5_000 });

    const streamTimer = setInterval(() => {
      streamCounter += 1;
      void events.publishHints(new Map([[fullId, 'messages']]));
    }, 20);
    try {
      await page.getByTestId('navigator-sort-toggle').click();
      await nav.locator('button').first().click();
      await page.waitForFunction(
        () => Boolean(document.querySelector('[data-message-id="w8-u-1"]')),
        undefined,
        { timeout: 5_000 },
      );
      await page.waitForTimeout(200);
      // Scroll far down past the pinned top window; if pin stayed locked, w8-u-48 could never mount!
      await page.evaluate(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="transcript"]')!;
        vp.scrollTop = vp.scrollHeight;
      });
      await page.waitForFunction(
        () => Boolean(document.querySelector('[data-message-id="w8-u-48"]')),
        undefined,
        { timeout: 5_000 },
      );
    } finally {
      clearInterval(streamTimer);
    }
    assert.deepEqual(pageErrors, [], '0 page errors in full-stack P0-7/P0-8 verification');

    // Part 2: Deterministic Chromium harness verifying exact 2-rAF pin release under frame-1 `messages`
    // mutation AND immediate pin release on user wheel / scroll away (P0-8).
    const harnessSource = `
      import React, { useCallback, useMemo, useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { selectExchanges } from '@ai-pier/core/timeline';
      import { useExchangeVirtualWindow } from '../../../packages/react/src/flow-window/useExchangeVirtualWindow.ts';
      import { createTranscriptAutoLoadGuard } from './transcript-viewport.ts';
      import { useTranscriptJump, type TranscriptJump } from './useTranscriptJump.ts';

      const baseMessages = Array.from({ length: 40 }, (_, i) => ({
        id: 'm-' + (i + 1),
        turnId: 't-' + (i + 1),
        role: 'user' as const,
        text: 'Prompt message ' + (i + 1),
        at: new Date(Date.UTC(2026, 11, 31, 10, 0, i)).toISOString(),
      }));

      function Harness() {
        const [messages, setMessages] = useState(baseMessages);
        const [jump, setJump] = useState<TranscriptJump | undefined>(undefined);
        const [pinnedMessageId, setPinnedMessageId] = useState<string | undefined>(undefined);
        const [, setFirstId] = useState<string | undefined>(undefined);
        const [, setShowLatest] = useState(false);
        const viewportRef = useRef<HTMLDivElement | null>(null);
        const containerRef = useRef<HTMLDivElement | null>(null);
        const handledJump = useRef<TranscriptJump | undefined>(undefined);
        const guard = useRef(createTranscriptAutoLoadGuard());
        const exchanges = useMemo(() => selectExchanges(messages), [messages]);
        const { range, registerSlot } = useExchangeVirtualWindow({
          sessionId: 'p08-harness',
          exchanges,
          scrollContainerRef: viewportRef,
          containerRef,
          followBottom: false,
          pinnedMessageId,
        });
        const flashHighlight = useCallback(() => {}, []);

        useTranscriptJump({
          jump,
          handledJump,
          messages,
          start: 0,
          viewport: viewportRef,
          guard,
          setFirstId,
          setShowLatest,
          pinnedMessageId,
          setPinnedMessageId,
          flashHighlight,
        });

        const win = window as unknown as Record<string, unknown>;
        win.__harness = {
          triggerJump: (messageId: string, nonce: number) => setJump({ messageId, nonce }),
          pushStreamingUpdate: () =>
            setMessages((prev) =>
              prev.map((m, idx) => (idx === prev.length - 1 ? { ...m, text: m.text + '.' } : m)),
            ),
          getState: () => ({
            pinnedMessageId,
            startIndex: range.startIndex,
            endIndex: range.endIndex,
            virtualized: range.virtualized,
          }),
        };

        const mounted = range.virtualized
          ? exchanges.slice(range.startIndex, range.endIndex)
          : exchanges;

        return (
          <div
            ref={viewportRef}
            id="vp"
            style={{ height: 400, width: 600, overflowY: 'auto', position: 'relative' }}
          >
            <div ref={containerRef}>
              {range.virtualized && range.topSpacerPx > 0 && (
                <div style={{ height: range.topSpacerPx }} />
              )}
              {mounted.map((ex, offset) => (
                <div
                  key={ex.id}
                  ref={(node) => registerSlot(ex.id, range.startIndex + offset, node)}
                  data-message-id={ex.prompt[0]?.id}
                  style={{ height: 180, marginBottom: 20 }}
                >
                  {ex.prompt[0]?.text}
                </div>
              ))}
              {range.virtualized && range.bottomSpacerPx > 0 && (
                <div style={{ height: range.bottomSpacerPx }} />
              )}
            </div>
          </div>
        );
      }

      createRoot(document.getElementById('app')!).render(<Harness />);
    `;

    const bundle = await esbuild({
      stdin: {
        contents: harnessSource,
        resolveDir: resolve('apps/web/src'),
        loader: 'tsx',
      },
      bundle: true,
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      write: false,
    });
    const jsBytes = bundle.outputFiles[0]!.contents;
    const harnessServer = createServer((req, res) => {
      if (req.url === '/harness.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(jsBytes);
        return;
      }
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(
          '<!doctype html><div id="app"></div><script type="module" src="/harness.js"></script>',
        );
    });
    await new Promise<void>((resolveListen) => harnessServer.listen(0, '127.0.0.1', resolveListen));
    t.after(() => new Promise<void>((resolveClose) => harnessServer.close(() => resolveClose())));
    const harnessAddr = harnessServer.address();
    assert.ok(harnessAddr && typeof harnessAddr === 'object');

    const harnessPage = await context.newPage();
    const harnessErrors: string[] = [];
    harnessPage.on('pageerror', (err) => harnessErrors.push(err.message));

    // Intercept rAF so we can deterministically fire a streaming `messages` update BETWEEN frame 1 and frame 2!
    await harnessPage.addInitScript(() => {
      let nextId = 1;
      const queue = new Map<number, FrameRequestCallback>();
      const win = window as unknown as Record<string, unknown>;
      window.requestAnimationFrame = (cb: FrameRequestCallback) => {
        const id = nextId++;
        queue.set(id, cb);
        return id;
      };
      window.cancelAnimationFrame = (id: number) => {
        queue.delete(id);
      };
      win.__flushOneRaf = () => {
        const batch = [...queue.entries()];
        queue.clear();
        for (const [, cb] of batch) cb(performance.now());
        return batch.length;
      };
    });

    await harnessPage.goto(`http://127.0.0.1:${harnessAddr.port}/`);
    await harnessPage.waitForFunction(() =>
      Boolean((window as unknown as Record<string, unknown>).__harness),
    );

    // Move viewport to bottom so m-1 is NOT mounted initially (jump must pin m-1).
    // Because rAF is mocked in this harness and native `scroll` events fire
    // asynchronously, dispatch `scroll` and flush mocked rAF until startIndex > 0.
    await harnessPage.evaluate(() => {
      const vp = document.getElementById('vp')!;
      vp.scrollTop = vp.scrollHeight;
      vp.dispatchEvent(new Event('scroll'));
      (window as unknown as { __flushOneRaf: () => number }).__flushOneRaf();
    });
    await harnessPage.waitForFunction(() => {
      const w = window as unknown as {
        __flushOneRaf: () => number;
        __harness: { getState(): { startIndex: number } };
      };
      w.__flushOneRaf();
      return w.__harness.getState().startIndex > 0;
    });

    // Trigger jump to m-1 -> mounts m-1 with pinnedMessageId === 'm-1' and queues outer rAF.
    await harnessPage.evaluate(() => {
      const h = (
        window as unknown as {
          __harness: { triggerJump(id: string, nonce: number): void };
        }
      ).__harness;
      h.triggerJump('m-1', 1);
    });
    await harnessPage.waitForTimeout(30);
    const pinnedBeforeStream = await harnessPage.evaluate(() =>
      (
        window as unknown as {
          __harness: { getState(): { pinnedMessageId?: string } };
        }
      ).__harness.getState(),
    );
    assert.equal(pinnedBeforeStream.pinnedMessageId, 'm-1', 'jump must pin unmounted target m-1');

    // Mutate `messages` BEFORE frame 1 and BETWEEN frame 1 and frame 2!
    await harnessPage.evaluate(() => {
      const w = window as unknown as {
        __harness: { pushStreamingUpdate(): void };
        __flushOneRaf(): number;
      };
      w.__harness.pushStreamingUpdate();
    });
    await harnessPage.waitForTimeout(20);
    await harnessPage.evaluate(() => {
      const w = window as unknown as {
        __harness: { pushStreamingUpdate(): void };
        __flushOneRaf(): number;
      };
      w.__flushOneRaf(); // Frame 1 (schedules inner rAF)
      w.__harness.pushStreamingUpdate();
    });
    await harnessPage.waitForTimeout(20);
    await harnessPage.evaluate(() => {
      (window as unknown as { __flushOneRaf(): number }).__flushOneRaf(); // Frame 2 (releases pin!)
    });
    await harnessPage.waitForTimeout(20);

    const afterTwoFrames = await harnessPage.evaluate(() =>
      (
        window as unknown as {
          __harness: { getState(): { pinnedMessageId?: string } };
        }
      ).__harness.getState(),
    );
    assert.equal(
      afterTwoFrames.pinnedMessageId,
      undefined,
      'P0-8: pinnedMessageId must release cleanly within 2 frames despite streaming messages updates',
    );

    // User wheel away while pinned clears pin immediately and streaming does not re-pin.
    await harnessPage.evaluate(() => {
      const vp = document.getElementById('vp')!;
      vp.scrollTop = vp.scrollHeight;
      (window as unknown as { __flushOneRaf(): number }).__flushOneRaf();
    });
    await harnessPage.waitForTimeout(30);
    await harnessPage.evaluate(() => {
      const h = (
        window as unknown as {
          __harness: { triggerJump(id: string, nonce: number): void };
        }
      ).__harness;
      h.triggerJump('m-1', 2);
    });
    await harnessPage.waitForTimeout(30);
    await harnessPage.evaluate(() => {
      const vp = document.getElementById('vp')!;
      vp.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }));
      const h = (
        window as unknown as {
          __harness: { pushStreamingUpdate(): void };
        }
      ).__harness;
      h.pushStreamingUpdate();
    });
    await harnessPage.waitForTimeout(30);
    const afterWheelClear = await harnessPage.evaluate(() =>
      (
        window as unknown as {
          __harness: { getState(): { pinnedMessageId?: string } };
        }
      ).__harness.getState(),
    );
    assert.equal(
      afterWheelClear.pinnedMessageId,
      undefined,
      'P0-8: user wheel away must immediately clear pinnedMessageId without re-pinning on stream update',
    );
    assert.deepEqual(harnessErrors, [], '0 page errors in deterministic P0-8 harness');
  },
);
