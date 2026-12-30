import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { basename } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import type { Detail, Session } from '@ai-pier/core';

interface FastifyReplyLike {
  sent: boolean;
  type(value: string): FastifyReplyLike;
  code(status: number): FastifyReplyLike;
  send(payload: unknown): unknown;
}

interface FastifyRequestLike<P = Record<string, string>> {
  params: P;
  raw: import('node:http').IncomingMessage;
}

interface FastifyAppLike {
  get<P = Record<string, string>>(
    path: string,
    handler: (req: FastifyRequestLike<P>, reply: FastifyReplyLike) => Promise<unknown>,
  ): void;
  listen(opts: { port: number; host: string }): Promise<string>;
  close(): Promise<void>;
}

const requireFromDaemon = createRequire(new URL('../../daemon/package.json', import.meta.url));
const Fastify = requireFromDaemon('fastify') as (opts?: { logger?: boolean }) => FastifyAppLike;

const html = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<div id="root"></div>
<script type="module" src="/fixture.js"></script>`;

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

test('real Fastify + Chromium rapid session switching achieves P95 < 100ms, prefetch hit, and zero cross-session bleed', async () => {
  const bundle = await build({
    entryPoints: {
      fixture: fileURLToPath(new URL('./session-switch-instant.fixture.tsx', import.meta.url)),
    },
    bundle: true,
    jsx: 'automatic',
    format: 'esm',
    outdir: 'out',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  });
  const assets = new Map(
    bundle.outputFiles.map((file) => ['/' + basename(file.path), file.contents]),
  );

  const sessions: Session[] = Array.from({ length: 65 }, (_, i) => {
    const id = `codex:bench-${String(i).padStart(3, '0')}`;
    return {
      id,
      nativeId: id,
      agent: 'codex',
      cwd: '/tmp/bench',
      title: `Bench Session #${i}`,
      updatedAt: `2026-12-30T10:00:${String(i % 60).padStart(2, '0')}.000Z`,
      activity: { state: 'idle' },
    };
  });

  const detailRequests = new Map<string, number>();
  let abortedRequests = 0;

  const app = Fastify({ logger: false });
  app.get('/', async (_req, reply) => {
    reply.type('text/html; charset=utf-8').send(html);
  });
  app.get('/fixture.js', async (_req, reply) => {
    reply.type('text/javascript; charset=utf-8').send(assets.get('/fixture.js'));
  });
  app.get('/api/sessions', async () => ({ sessions, issues: [] }));
  app.get<{ id: string }>('/api/sessions/:id', async (req, reply) => {
    const id = req.params.id;
    detailRequests.set(id, (detailRequests.get(id) ?? 0) + 1);
    const session = sessions.find((s) => s.id === id);
    if (!session) return reply.code(404).send({ error: 'not_found' });
    // Session #50 intentionally delays slightly so we can verify stale request cancellation
    if (id === 'codex:bench-050') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 60);
        req.raw.once('close', () => {
          if (!reply.sent) abortedRequests += 1;
          clearTimeout(timer);
          resolve();
        });
      });
    }
    const detail: Detail = {
      session,
      access: { mode: 'reply' },
      acceptsImages: false,
      messages: [
        { id: `u-${id}`, role: 'user', text: `Prompt for ${id}` },
        { id: `a-${id}`, role: 'assistant', text: `Exclusive answer payload for ${id}` },
      ],
    };
    return detail;
  });

  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(address, { waitUntil: 'networkidle' });
    await page.waitForSelector(
      '[data-testid="active-thread"][data-rendered-session-id="codex:bench-000"]',
    );

    // 1. Verify hover prefetch hit (prefetch before click -> zero duplicate fetch & instant switch)
    const prefetchTarget = 'codex:bench-005';
    assert.equal(detailRequests.get(prefetchTarget) ?? 0, 0);
    await page.hover(`button[data-session-id="${prefetchTarget}"]`);
    await page.waitForTimeout(120);
    assert.equal(
      detailRequests.get(prefetchTarget),
      1,
      'hovering session row should trigger low-priority prefetch',
    );
    const prefetchStart = performance.now();
    await page.click(`button[data-session-id="${prefetchTarget}"]`);
    await page.waitForSelector(
      `[data-testid="active-thread"][data-rendered-session-id="${prefetchTarget}"]`,
    );
    const prefetchHitMs = performance.now() - prefetchStart;
    assert.equal(
      detailRequests.get(prefetchTarget),
      1,
      'clicking a prefetched session must reuse warm cache without duplicate fetch',
    );

    // 2. Verify rapid switching 55 times across cold and warm sessions with zero cross-session bleed
    const switchDurations: number[] = [];
    for (let step = 1; step <= 55; step += 1) {
      const targetIdx = step <= 45 ? step : step - 35; // mix cold misses & warm hits
      const targetId = sessions[targetIdx]!.id;
      const btn = page.locator(`button[data-session-id="${targetId}"]`);
      const started = performance.now();
      await btn.dispatchEvent('pointerdown', { button: 0, bubbles: true });
      await page.waitForSelector(
        `[data-testid="active-thread"][data-rendered-session-id="${targetId}"]`,
      );
      const elapsed = performance.now() - started;
      switchDurations.push(elapsed);

      const domCheck = await page.evaluate(() => {
        const main = document.querySelector('[data-testid="active-thread"]');
        const msgs = Array.from(document.querySelectorAll('[data-testid="thread-message"]'));
        return {
          selected: main?.getAttribute('data-session-id') ?? '',
          rendered: main?.getAttribute('data-rendered-session-id') ?? '',
          msgSessions: msgs.map((el) => el.getAttribute('data-msg-session') ?? ''),
          texts: msgs.map((el) => el.textContent ?? ''),
        };
      });
      assert.equal(domCheck.selected, targetId);
      assert.equal(domCheck.rendered, targetId);
      assert.ok(domCheck.msgSessions.length >= 2);
      for (const sid of domCheck.msgSessions) {
        assert.equal(
          sid,
          targetId,
          `cross-session bleed detected: expected ${targetId}, got ${sid}`,
        );
      }
      assert.ok(domCheck.texts.some((t) => t.includes(`Exclusive answer payload for ${targetId}`)));
    }

    // 3. Rapidly click slow session #50 then immediately jump to #51 -> stale request aborted, zero bleed
    await page.locator('button[data-session-id="codex:bench-050"]').dispatchEvent('pointerdown', {
      button: 0,
      bubbles: true,
    });
    await page.waitForTimeout(5);
    await page.locator('button[data-session-id="codex:bench-051"]').dispatchEvent('pointerdown', {
      button: 0,
      bubbles: true,
    });
    await page.waitForSelector(
      '[data-testid="active-thread"][data-rendered-session-id="codex:bench-051"]',
    );
    await page.waitForTimeout(80);
    const finalRendered = await page
      .locator('[data-testid="active-thread"]')
      .getAttribute('data-rendered-session-id');
    assert.equal(
      finalRendered,
      'codex:bench-051',
      'late response from #50 must never overwrite #51',
    );

    const p50 = percentile(switchDurations, 50);
    const p95 = percentile(switchDurations, 95);
    const maxMs = Math.max(...switchDurations);
    console.log(
      `[session-switch-instant] count=${switchDurations.length} prefetchHitMs=${prefetchHitMs.toFixed(1)} p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${maxMs.toFixed(1)}ms abortedStale=${abortedRequests}`,
    );
    assert.ok(p95 < 100, `Expected rapid session switch P95 < 100ms, got ${p95.toFixed(1)}ms`);
  } finally {
    await browser.close();
    await app.close();
  }
});

test('P1-11: dual-pane prefetch hover Y->Z and primary switch never cancel active side-pane query for Y, and non-cancel prefetch errors surface diagnostics', async () => {
  const dualPaneFixture = `
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { historyLimits } from '@ai-pier/core';
import { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import {
  SessionPrefetchScheduler,
  createLifecyclePrefetchTarget,
  useCancelStaleSessionQueries,
} from '../src/session-switch-scheduler.ts';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 0 } },
});

const lifecycle = createPierLifecycle(
  {
    async list({ signal }) {
      const res = await fetch('/api/sessions', { signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    },
    async read(id, { signal, recentTurns, toolBodies }) {
      const params = new URLSearchParams();
      if (recentTurns !== undefined) params.set('turns', String(recentTurns));
      if (toolBodies) params.set('toolBodies', toolBodies);
      const res = await fetch('/api/sessions/' + encodeURIComponent(id) + '?' + params, { signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    },
  },
  queryClient,
  { scope: 'dual-pane-p1-11' },
);

window.__p11PrefetchErrors = [];

function Pane({ selected, testId }) {
  const cache = useQueryClient();
  useCancelStaleSessionQueries(cache, lifecycle, selected);
  const detail = useQuery({
    ...lifecycle.detailOptions(selected, {
      recentTurns: historyLimits.recentTurns,
      toolBodies: 'on-demand',
    }),
    staleTime: 5_000,
    enabled: Boolean(selected),
  });
  const owned = detail.data && detail.data.session.id === selected ? detail.data : undefined;
  return (
    <section
      data-testid={testId}
      data-session-id={selected}
      data-rendered-session-id={owned?.session.id ?? ''}
      data-fetch-status={detail.fetchStatus}
    >
      {owned ? owned.messages[1]?.text : 'Loading ' + selected}
    </section>
  );
}

function DualPaneApp() {
  const cache = useQueryClient();
  const [sessions, setSessions] = useState([]);
  const [mainSelected, setMainSelected] = useState('codex:a');
  const [sideSelected] = useState('codex:y');
  const sidebarRef = useRef(null);
  const mainRef = useRef(mainSelected);
  mainRef.current = mainSelected;

  useEffect(() => {
    void fetch('/api/sessions')
      .then((r) => r.json())
      .then((data) => setSessions(data.sessions));
  }, []);

  useEffect(() => {
    const el = sidebarRef.current;
    if (!el) return;
    const scheduler = new SessionPrefetchScheduler({
      cache,
      getQueryOptions: createLifecyclePrefetchTarget(lifecycle),
      debounceMs: 25,
      staleTimeMs: 30_000,
      onPrefetchError: (sessionId, error) => {
        window.__p11PrefetchErrors.push({
          sessionId,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    });
    const onHover = (e) => {
      const target = e.target instanceof Element ? e.target.closest('[data-session-id]') : null;
      const sid = target?.getAttribute('data-session-id');
      if (sid) scheduler.schedule(sid, mainRef.current);
    };
    el.addEventListener('pointerover', onHover);
    return () => {
      el.removeEventListener('pointerover', onHover);
      scheduler.dispose();
    };
  }, [cache]);

  return (
    <div style={{ display: 'flex' }}>
      <aside ref={sidebarRef} data-testid="dual-sidebar">
        {sessions.map((s) => (
          <button
            key={s.id}
            type="button"
            data-session-id={s.id}
            onClick={() => setMainSelected(s.id)}
          >
            {s.title}
          </button>
        ))}
      </aside>
      <Pane selected={mainSelected} testId="main-thread" />
      <Pane selected={sideSelected} testId="side-thread" />
    </div>
  );
}

createRoot(document.getElementById('root')).render(
  <QueryClientProvider client={queryClient}>
    <DualPaneApp />
  </QueryClientProvider>,
);
`;

  const bundle = await build({
    stdin: {
      contents: dualPaneFixture,
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      sourcefile: 'dual-pane-p1-11.fixture.tsx',
      loader: 'tsx',
    },
    bundle: true,
    jsx: 'automatic',
    format: 'esm',
    outfile: 'fixture.js',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  });
  const fixtureJs = bundle.outputFiles[0]!.contents;

  const ids = [
    'codex:a',
    'codex:y',
    'codex:z',
    'codex:x',
    'codex:slow-unobserved',
    'codex:err-500',
  ];
  const sessions: Session[] = ids.map((id, i) => ({
    id,
    nativeId: id,
    agent: 'codex',
    cwd: '/tmp/dual-pane',
    title: `Session ${id}`,
    updatedAt: `2026-12-30T10:00:${String(i).padStart(2, '0')}.000Z`,
    activity: { state: 'idle' },
  }));

  let releaseY!: () => void;
  const holdY = new Promise<void>((resolve) => {
    releaseY = resolve;
  });
  let yStarted!: () => void;
  const yInFlight = new Promise<void>((resolve) => {
    yStarted = resolve;
  });
  let releaseSlowUnobserved!: () => void;
  const holdSlowUnobserved = new Promise<void>((resolve) => {
    releaseSlowUnobserved = resolve;
  });
  let slowUnobservedStarted!: () => void;
  const slowUnobservedInFlight = new Promise<void>((resolve) => {
    slowUnobservedStarted = resolve;
  });

  const requestCounts = new Map<string, number>();
  let yAborted = 0;
  let slowUnobservedAborted = 0;

  const app = Fastify({ logger: false });
  app.get('/', async (_req, reply) => {
    reply.type('text/html; charset=utf-8').send(html);
  });
  app.get('/fixture.js', async (_req, reply) => {
    reply.type('text/javascript; charset=utf-8').send(fixtureJs);
  });
  app.get('/api/sessions', async () => ({ sessions, issues: [] }));
  app.get<{ id: string }>('/api/sessions/:id', async (req, reply) => {
    const id = req.params.id;
    requestCounts.set(id, (requestCounts.get(id) ?? 0) + 1);
    if (id === 'codex:err-500') {
      return reply.code(500).send({ error: 'boom' });
    }
    if (id === 'codex:y') {
      yStarted();
      let aborted = false;
      await new Promise<void>((resolve) => {
        const onClose = () => {
          if (!reply.sent) {
            aborted = true;
            yAborted += 1;
          }
          resolve();
        };
        req.raw.once('close', onClose);
        void holdY.then(() => {
          req.raw.removeListener('close', onClose);
          resolve();
        });
      });
      if (aborted) return;
    }
    if (id === 'codex:slow-unobserved') {
      slowUnobservedStarted();
      let aborted = false;
      await new Promise<void>((resolve) => {
        const onClose = () => {
          if (!reply.sent) {
            aborted = true;
            slowUnobservedAborted += 1;
          }
          resolve();
        };
        req.raw.once('close', onClose);
        void holdSlowUnobserved.then(() => {
          req.raw.removeListener('close', onClose);
          resolve();
        });
      });
      if (aborted) return;
    }
    const session = sessions.find((s) => s.id === id)!;
    const detail: Detail = {
      session,
      access: { mode: 'reply' },
      acceptsImages: false,
      messages: [
        { id: `u-${id}`, role: 'user', text: `Prompt for ${id}` },
        { id: `a-${id}`, role: 'assistant', text: `Exclusive answer payload for ${id}` },
      ],
    };
    return detail;
  });

  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(address, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="main-thread"][data-rendered-session-id="codex:a"]');
    await yInFlight;
    assert.equal(requestCounts.get('codex:y'), 1);

    // 1. Hover actively loading side-pane session Y, then move to uncached Z.
    await page.hover('button[data-session-id="codex:y"]');
    await page.waitForTimeout(70);
    await page.hover('button[data-session-id="codex:z"]');
    await page.waitForTimeout(100);
    assert.equal(
      requestCounts.get('codex:z'),
      1,
      'hovering uncached Z should still trigger prefetch for Z',
    );
    assert.equal(yAborted, 0, 'hovering Y then Z MUST NOT cancel active side-pane query for Y');

    // 2. Switch primary pane A -> Y (shared with side pane) -> X.
    await page.click('button[data-session-id="codex:y"]');
    await page.waitForTimeout(30);
    await page.click('button[data-session-id="codex:x"]');
    await page.waitForSelector('[data-testid="main-thread"][data-rendered-session-id="codex:x"]');
    await page.waitForTimeout(50);
    assert.equal(
      yAborted,
      0,
      'switching primary pane away from Y while side pane still observes Y MUST NOT cancel Y',
    );

    // 3. Release Y -> side pane renders cleanly from its original uninterrupted request.
    releaseY();
    await page.waitForSelector('[data-testid="side-thread"][data-rendered-session-id="codex:y"]');
    assert.equal(yAborted, 0);
    assert.equal(requestCounts.get('codex:y'), 1);
    const sideText = await page.locator('[data-testid="side-thread"]').textContent();
    assert.ok(sideText?.includes('Exclusive answer payload for codex:y'));

    // 4. Unobserved stale primary session query MUST still be cancelled on switch.
    await page.click('button[data-session-id="codex:slow-unobserved"]');
    await slowUnobservedInFlight;
    await page.click('button[data-session-id="codex:a"]');
    await page.waitForSelector('[data-testid="main-thread"][data-rendered-session-id="codex:a"]');
    await page.waitForTimeout(60);
    assert.ok(
      slowUnobservedAborted >= 1,
      'switching away from an unobserved slow session must still cancel its stale fetch',
    );

    // 5. Non-cancellation prefetch error (HTTP 500) must surface diagnostics (0 silent catch).
    await page.hover('button[data-session-id="codex:err-500"]');
    await page.waitForFunction(
      () =>
        Array.isArray(
          (window as unknown as { __p11PrefetchErrors?: Array<{ sessionId: string }> })
            .__p11PrefetchErrors,
        ) &&
        (
          window as unknown as { __p11PrefetchErrors: Array<{ sessionId: string }> }
        ).__p11PrefetchErrors.some((entry) => entry.sessionId === 'codex:err-500'),
      undefined,
      { timeout: 5_000 },
    );
  } finally {
    releaseY();
    releaseSlowUnobserved();
    await browser.close();
    await app.close();
  }
});
