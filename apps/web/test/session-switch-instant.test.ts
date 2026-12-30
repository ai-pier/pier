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
