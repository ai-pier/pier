import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';

// Regression for the v0.15.5 embed livelock: SSE refresh calls raced the slow
// initial read, every call superseded the previous sequence, responses were
// discarded and the loading flag never cleared (dozens of overlapping GETs).
// This suite drives a real node HTTP server (600ms delayed reads), a real SSE
// channel and a real Chromium bundle of the React embed.

const READ_DELAY_MS = 600;

interface SessionStats {
  total: number;
  active: number;
  maxConcurrent: number;
  versions: number[];
}

function emptyStats(): SessionStats {
  return { total: 0, active: 0, maxConcurrent: 0, versions: [] };
}

const SHELL_HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; height: 100%; background: #fff; }
  #root { padding: 12px; }
  #switch-btn { margin-bottom: 12px; }
  .dlg-embed-loading { padding: 24px; color: #444; }
</style></head>
<body><div id="root"></div><script type="module" src="/host.js"></script></body></html>`;

function entrySource(): string {
  return `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PierSessionEmbed } from '@ai-pier/react';
import '@ai-pier/react/styles.css';

const params = new URLSearchParams(location.search);
const initialSession = params.get('session') || 'burst150';
const nextSession = params.get('next') || 'switchB';

const realClient = {
  async read(id) {
    const res = await fetch('/api/sessions/' + encodeURIComponent(id));
    if (!res.ok) throw new Error('read failed: ' + res.status);
    return res.json();
  },
  async readLive() {
    return { sessionId: '', version: { epoch: 'e', sequence: 0 }, messages: [] };
  },
  async approvals() {
    return [];
  },
  subscribe(handler) {
    const es = new EventSource('/api/events');
    es.onmessage = (event) => {
      try { handler(JSON.parse(event.data)); } catch { /* malformed frame */ }
    };
    return () => es.close();
  },
};

function Host() {
  const [sessionId, setSessionId] = useState(initialSession);
  return createElement(
    'div',
    null,
    createElement(
      'button',
      { id: 'switch-btn', type: 'button', onClick: () => setSessionId(nextSession) },
      'switch-session',
    ),
    createElement(PierSessionEmbed, {
      client: realClient,
      sessionId,
      locale: 'zh',
      showHeader: false,
    }),
  );
}

createRoot(document.getElementById('root')).render(createElement(Host));
`;
}

interface Harness {
  origin: string;
  stats: (session: string) => Promise<SessionStats>;
  reset: (session: string) => Promise<void>;
  burst: (session: string, interval: number, count: number, startDelay: number) => Promise<void>;
  close: () => Promise<void>;
}

async function buildHarness(t: { after: (fn: () => void) => void }): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'pier-embed-storm-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const resolveDir = fileURLToPath(new URL('../packages/react', import.meta.url));
  const result = await build({
    stdin: { contents: entrySource(), sourcefile: 'host.ts', resolveDir, loader: 'ts' },
    outdir: join(directory, 'out'),
    entryNames: 'host',
    format: 'esm',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
    bundle: true,
  });
  const assets = new Map<string, Buffer>();
  for (const file of result.outputFiles ?? []) {
    assets.set('/' + file.path.split('/').pop(), Buffer.from(file.contents));
  }

  const statsBySession = new Map<string, SessionStats>();
  const sseClients = new Set<ServerResponse>();
  const burstTimers = new Set<ReturnType<typeof setTimeout>>();

  const statsFor = (session: string): SessionStats => {
    let stats = statsBySession.get(session);
    if (!stats) {
      stats = emptyStats();
      statsBySession.set(session, stats);
    }
    return stats;
  };

  const broadcast = (payload: unknown): void => {
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) res.write(frame);
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(SHELL_HTML);
      return;
    }

    if (req.method === 'GET' && path === '/host.js') {
      const asset = assets.get('/host.js');
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.end(asset);
      return;
    }

    if (req.method === 'GET' && path === '/host.css') {
      const asset = assets.get('/host.css');
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      res.end(asset ?? '');
      return;
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
    if (req.method === 'GET' && sessionMatch) {
      const session = decodeURIComponent(sessionMatch[1]!);
      const stats = statsFor(session);
      stats.total += 1;
      stats.active += 1;
      stats.maxConcurrent = Math.max(stats.maxConcurrent, stats.active);
      const version = stats.total;
      stats.versions.push(version);
      const timer = setTimeout(() => {
        stats.active -= 1;
        if (res.writableEnded) return;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            session: {
              id: session,
              nativeId: session,
              agent: 'codex',
              cwd: '/repo/demo',
              title: 'storm ' + session,
              updatedAt: '2026-12-19T00:00:00Z',
              activity: { state: 'idle' },
            },
            access: { mode: 'reply', reason: '' },
            acceptsImages: false,
            canReview: false,
            messages: [
              {
                id: `m-${session}-v${version}`,
                turnId: `t-${session}`,
                role: 'user',
                text: `P0MARKER${session.toUpperCase()}V${version}`,
              },
            ],
            turns: [{ id: `t-${session}`, status: 'completed' }],
          }),
        );
      }, READ_DELAY_MS);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    if (req.method === 'GET' && path === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      const keepalive = setInterval(() => res.write(': ping\n\n'), 15_000);
      req.on('close', () => {
        clearInterval(keepalive);
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'GET' && path === '/__stats') {
      const session = url.searchParams.get('session') ?? '';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(statsFor(session)));
      return;
    }

    if (req.method === 'POST' && path === '/__reset') {
      const session = url.searchParams.get('session') ?? '';
      statsBySession.set(session, emptyStats());
      res.end('{}');
      return;
    }

    if (req.method === 'POST' && path === '/__burst') {
      const session = url.searchParams.get('session') ?? '';
      const interval = Number(url.searchParams.get('interval') ?? '150');
      const count = Number(url.searchParams.get('count') ?? '10');
      const startDelay = Number(url.searchParams.get('startDelay') ?? '200');
      let sent = 0;
      const tick = () => {
        broadcast({ sessionId: session, type: 'transcript.changed' });
        sent += 1;
        if (sent < count) {
          const timer = setTimeout(tick, interval);
          burstTimers.add(timer);
          timer.unref?.();
        }
      };
      const start = setTimeout(tick, startDelay);
      start.unref?.();
      burstTimers.add(start);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, count, interval }));
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;

  t.after(() => {
    for (const timer of burstTimers) clearTimeout(timer);
    for (const res of sseClients) res.destroy();
  });
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  t.after(close);

  return {
    origin,
    stats: async (session) =>
      (await (
        await fetch(`${origin}/__stats?session=${encodeURIComponent(session)}`)
      ).json()) as SessionStats,
    reset: async (session) => {
      await fetch(`${origin}/__reset?session=${encodeURIComponent(session)}`, { method: 'POST' });
    },
    burst: async (session, interval, count, startDelay) => {
      await fetch(
        `${origin}/__burst?session=${encodeURIComponent(session)}&interval=${interval}&count=${count}&startDelay=${startDelay}`,
        { method: 'POST' },
      );
    },
    close,
  };
}

async function launchBrowser(t: { after: (fn: () => void) => void }): Promise<Browser> {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox'],
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  return browser;
}

async function markerVisible(page: Page, marker: string): Promise<boolean> {
  return page.evaluate((text) => document.body.innerText.includes(text), marker);
}

test(
  'embed read stays single-flight under the mandated 150ms x10 transcript storm and renders the first response',
  { timeout: 60_000 },
  async (t) => {
    const harness = await buildHarness(t);
    const browser = await launchBrowser(t);
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

    await harness.reset('burst150');
    const startedAt = Date.now();
    await page.goto(`${harness.origin}/?session=burst150`);
    // Start the burst while the 600ms initial read is still in flight.
    await harness.burst('burst150', 150, 10, 250);

    // (2) The first (600ms) response is applied and immediately clears loading;
    // it must never be discarded by later refresh sequencing.
    await page.waitForFunction(() => document.body.innerText.includes('P0MARKERBURST150V1'), {
      timeout: 15_000,
    });
    const firstRenderMs = Date.now() - startedAt;
    assert.ok(firstRenderMs < 3000, `first response rendered too late: ${firstRenderMs}ms`);
    await page.waitForSelector('.dlg-embed-loading', { state: 'detached', timeout: 10_000 });

    // The single coalesced trailing silent refresh lands as v2.
    await page.waitForFunction(() => document.body.innerText.includes('P0MARKERBURST150V2'), {
      timeout: 15_000,
    });
    await page.waitForTimeout(400);

    const stats = await harness.stats('burst150');
    // (1) Strict single-flight: never more than one concurrent read.
    assert.equal(stats.maxConcurrent, 1, `concurrent reads: ${JSON.stringify(stats)}`);
    // (3) One initial read + at most one merged silent refresh.
    assert.equal(stats.total, 2, `read count: ${JSON.stringify(stats)}`);
    assert.equal(stats.active, 0);
    assert.deepEqual(stats.versions, [1, 2]);
    assert.equal(await markerVisible(page, 'P0MARKERBURST150V2'), true);
    assert.deepEqual(errors, [], errors.join('\n'));
  },
);

test(
  'embed coalesces an overlapping 220ms-cadence SSE storm into one flight plus trailing reloads',
  { timeout: 60_000 },
  async (t) => {
    const harness = await buildHarness(t);
    const browser = await launchBrowser(t);
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

    await harness.reset('storm220');
    await page.goto(`${harness.origin}/?session=storm220`);
    // 220ms > 180ms debounce, so every event schedules a refresh: this phase
    // genuinely overlaps 600ms reads and fails on the old sequence-per-call code.
    await harness.burst('storm220', 220, 8, 200);

    await page.waitForFunction(() => document.body.innerText.includes('P0MARKERSTORM220V1'), {
      timeout: 15_000,
    });
    await page.waitForSelector('.dlg-embed-loading', { state: 'detached', timeout: 10_000 });

    // Wait until the read stream settles (no active requests for 700ms).
    let settled = 0;
    let lastTotal = -1;
    for (let i = 0; i < 60; i += 1) {
      await page.waitForTimeout(300);
      const stats = await harness.stats('storm220');
      if (stats.active === 0 && stats.total === lastTotal) {
        settled += 1;
        if (settled >= 3) break;
      } else {
        settled = 0;
        lastTotal = stats.total;
      }
    }

    const stats = await harness.stats('storm220');
    assert.equal(stats.active, 0, 'reads should settle');
    assert.equal(stats.maxConcurrent, 1, `concurrent reads: ${JSON.stringify(stats)}`);
    // Coalescing bounds the cascade: 1 initial + a small chain of trailing reads.
    assert.ok(stats.total <= 6, `read count should be bounded, got ${stats.total}`);
    assert.ok(stats.total >= 2, 'expected at least one silent refresh');
    const rendered = await page.evaluate(() => document.body.innerText);
    assert.ok(/P0MARKERSTORM220V\d+/.test(rendered), 'a refreshed marker must render');
    assert.equal(
      await page.locator('.dlg-embed-loading').count(),
      0,
      'loading spinner must not remain stuck',
    );
    assert.deepEqual(errors, [], errors.join('\n'));
  },
);

test(
  'session switch invalidates the slow old-session response and renders the new session',
  { timeout: 60_000 },
  async (t) => {
    const harness = await buildHarness(t);
    const browser = await launchBrowser(t);
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

    await harness.reset('switchA');
    await harness.reset('switchB');
    await page.goto(`${harness.origin}/?session=switchA&next=switchB`);
    await page.waitForSelector('#switch-btn', { timeout: 10_000 });
    // Switch while the 600ms A read is still in flight.
    await page.waitForTimeout(150);
    await page.click('#switch-btn');

    await page.waitForFunction(() => document.body.innerText.includes('P0MARKERSWITCHBV1'), {
      timeout: 15_000,
    });
    await page.waitForTimeout(900);

    const body = await page.evaluate(() => document.body.innerText);
    assert.ok(!body.includes('P0MARKERSWITCHA'), 'stale session A response must not render');
    assert.ok(body.includes('P0MARKERSWITCHB'));
    const statsA = await harness.stats('switchA');
    const statsB = await harness.stats('switchB');
    assert.equal(statsA.total, 1);
    assert.equal(statsA.active, 0);
    assert.equal(statsB.total, 1);
    assert.equal(statsB.active, 0);
    assert.equal(
      await page.locator('.dlg-embed-loading').count(),
      0,
      'loading must clear after switch',
    );
    assert.deepEqual(errors, [], errors.join('\n'));
  },
);
