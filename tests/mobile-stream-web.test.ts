import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, devices } from 'playwright';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

interface Probe {
  clock: number;
  attempts: string[];
  aligned: number;
  errors: string[];
  close(): void;
}

test('390px browser foreground and bfcache wakes replace a frozen SSE and align against a fresh daemon', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-mobile-stream-'));
  const session: NativeSession = {
    nativeId: 'mobile',
    title: 'Mobile',
    updatedAt: new Date().toISOString(),
    cwd: dir,
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup() {
      return session;
    },
    async read() {
      return { session, messages: [], access: { mode: 'reply' } };
    },
    async send() {
      assert.fail('Read-only browser regression');
    },
  };
  const service = new PierService([{ adapter, source: 'mobile' }], () => true);
  const id = (await service.list()).sessions[0].id;
  const journal = new SendJournal(dir);
  const server = buildServer({ service, journal });
  const bundle = await build({
    stdin: {
      resolveDir: resolve('packages/react'),
      contents: `
        import {PierClient, createSharedEventStream} from '@ai-pier/sdk';
        const probe = window.probe = {clock:0, attempts:[], aligned:0, errors:[]};
        const client = new PierClient({token:${JSON.stringify(journal.token)}, fetch: async(input, init) => {
          const url = new URL(input, location.href);
          if (url.pathname === '/api/events') {
            probe.attempts.push(url.search);
            if (probe.attempts.length === 1) {
              // Model a frozen fetch stream: its last ready frame is real SSE but it never
              // reports error/online and cannot deliver any new frames until replaced.
              return new Response(new ReadableStream({start(controller) {
                controller.enqueue(new TextEncoder().encode('event: ready\\nid: 7\\ndata: {}\\n\\n'));
                init.signal.addEventListener('abort', () => controller.error(init.signal.reason), {once:true});
              }}), {headers:{'content-type':'text/event-stream'}});
            }
          }
          return fetch(input, init);
        }});
        const stream = createSharedEventStream(client, {now: () => probe.clock});
        stream.subscribe(() => {}, {onReady() {
          Promise.all([client.list(), client.read(${JSON.stringify(id)})]).then(() => probe.aligned++, error => probe.errors.push(error.message));
        }});
        probe.close = () => stream.close();
      `,
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
  });
  server.get('/stream-probe.js', async (_req, reply) =>
    reply.type('text/javascript').send(bundle.outputFiles[0].text),
  );
  server.get('/stream-probe', async (_req, reply) =>
    reply.type('text/html').send('<script type="module" src="/stream-probe.js"></script>'),
  );
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  for (const signal of ['visibilitychange', 'pageshow'] as const) {
    const context = await browser.newContext({
      ...devices['iPhone 13'],
      viewport: { width: 390, height: 844 },
    });
    try {
      const page = await context.newPage();
      await page.goto(base + '/stream-probe');
      await page.waitForFunction(
        () => (window as unknown as { probe: Probe }).probe?.aligned === 1,
      );
      await page.evaluate((signal) => {
        const probe = (window as unknown as { probe: Probe }).probe;
        probe.clock = 60_000;
        if (signal === 'visibilitychange') {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'hidden',
          });
          document.dispatchEvent(new Event('visibilitychange'));
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible',
          });
          document.dispatchEvent(new Event('visibilitychange'));
          // Same resume can produce two browser lifecycle events; it must not open two links.
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        } else {
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        }
      }, signal);
      await page.waitForFunction(() => (window as unknown as { probe: Probe }).probe.aligned === 2);
      const result = await page.evaluate(() => {
        const probe = (window as unknown as { probe: Probe }).probe;
        return { attempts: probe.attempts, aligned: probe.aligned, errors: probe.errors };
      });
      assert.deepEqual(result, { attempts: ['', '?after=7'], aligned: 2, errors: [] });
      await page.evaluate(() => {
        (window as unknown as { probe: Probe }).probe.close();
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      assert.equal(
        await page.evaluate(() => (window as unknown as { probe: Probe }).probe.attempts.length),
        2,
      );
    } finally {
      await context.close();
    }
  }
});
