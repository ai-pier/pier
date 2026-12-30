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
import type { Adapter, Message, NativeSession, TurnSummary } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { asEventStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { createUsagePlugin } from '../plugins/usage/src/index.ts';

function buildLongTranscript(exchangeCount: number): {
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
      durationMs: 12_000,
    });
    // 1 user + 10 tool/reasoning steps + 1 assistant answer = 12..13 messages/exchange (~250 total for 20 exchanges)
    messages.push({
      id: `m-${++seq}`,
      turnId,
      role: 'user',
      text: `Round ${ex + 1}: Inspect module ${ex + 1} and summarize performance findings.`,
      at: new Date(startMs).toISOString(),
    });
    for (let step = 0; step < 10; step += 1) {
      const stepMs = startMs + (step + 1) * 800;
      messages.push({
        id: `m-${++seq}`,
        turnId,
        role: 'tool',
        text: `step-${ex}-${step}`,
        at: new Date(stepMs).toISOString(),
        completedAt: new Date(stepMs + 300).toISOString(),
        presentation: {
          kind: 'tool',
          name: step % 2 === 0 ? 'bash' : 'read',
          status: 'completed',
          command: step % 2 === 0 ? { text: `echo check-${ex}-${step}` } : undefined,
          readPath: step % 2 === 1 ? `src/module-${ex}-${step}.ts` : undefined,
        },
      });
    }
    messages.push({
      id: `m-${++seq}`,
      turnId,
      role: 'assistant',
      phase: 'final_answer',
      text:
        `### Summary for round ${ex + 1}\n\n` +
        `Verified **module-${ex + 1}** latency and checked \`exchange-${ex + 1}\` rendering stability.\n\n` +
        `- Anchor marker: \`EXCHANGE_MARKER_${ex + 1}\`\n` +
        `- Status: completed cleanly`,
      at: new Date(startMs + 11_000).toISOString(),
    });
  }
  return { messages, turns };
}

async function bundleMessageFlowHarness(): Promise<string> {
  const result = await build({
    stdin: {
      resolveDir: resolve('packages/react'),
      contents: `
        import { createElement as h, useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { MessageFlow } from './src/MessageFlow.tsx';
        import './src/flow-transcript.css';

        const renderCounts = {};
        window.__renderCounts = renderCounts;
        const renderers = {
          answer({ message, preset }) {
            renderCounts[message.id] = (renderCounts[message.id] || 0) + 1;
            return preset;
          },
        };

        function Harness() {
          const [catalogRev, setCatalogRev] = useState(0);
          const [messages, setMessages] = useState(() => window.__initialMessages);
          const [turns, setTurns] = useState(() => window.__initialTurns);
          const [active, setActive] = useState(false);

          window.__bumpCatalogRevision = () => {
            setCatalogRev((r) => r + 1);
            // Simulate a parent passing shallow-cloned arrays and fresh inline closures
            setMessages((prev) => prev.map((m) => ({ ...m })));
            setTurns((prev) => prev.map((t) => ({ ...t })));
          };

          window.__streamTailDelta = (text) => {
            setActive(true);
            setMessages((prev) => {
              const withoutTail = prev.filter((m) => m.turnId !== 'turn-live');
              return [
                ...withoutTail,
                {
                  id: 'live-user',
                  turnId: 'turn-live',
                  role: 'user',
                  text: 'Stream a new reply',
                  at: '2026-12-20T12:00:00.000Z',
                },
                {
                  id: 'live-answer',
                  turnId: 'turn-live',
                  role: 'assistant',
                  phase: 'final_answer',
                  text,
                  at: '2026-12-20T12:00:05.000Z',
                },
              ];
            });
            setTurns((prev) => {
              const withoutLive = prev.filter((t) => t.id !== 'turn-live');
              return [...withoutLive, { id: 'turn-live', status: 'running', startedAt: '2026-12-20T12:00:00.000Z' }];
            });
          };

          return h('div', { 'data-catalog-rev': String(catalogRev) },
            h(MessageFlow, {
              sessionId: 'perf-session',
              messages,
              turns,
              active,
              renderers,
              // Intentionally pass fresh inline closures on every parent render (matches real Web shell)
              onOpenMention: () => {},
              onOpenFile: () => {},
              onQuoteMessage: () => {},
              onForwardMessage: () => {},
              onEnterMultiSelect: () => {},
              onToggleMultiSelect: () => {},
            }),
          );
        }

        const root = createRoot(document.getElementById('root'));
        root.render(h(Harness));
      `,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    outfile: 'harness.js',
    write: false,
    jsx: 'automatic',
  });
  const js =
    result.outputFiles.find((f) => f.path.endsWith('.js'))?.text ?? result.outputFiles[0].text;
  const css = result.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '';
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script type="module">${js}</script></body></html>`;
}

test(
  'MessageFlow keeps settled historical exchanges at 0 re-renders across 10 catalogRevision bumps and live tail streaming',
  { timeout: 60_000 },
  async () => {
    const html = await bundleMessageFlowHarness();
    const { messages, turns } = buildLongTranscript(20);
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
      await page.addInitScript((serialized: string) => {
        const parsed = JSON.parse(serialized) as { messages: unknown; turns: unknown };
        (window as unknown as Record<string, unknown>).__initialMessages = parsed.messages;
        (window as unknown as Record<string, unknown>).__initialTurns = parsed.turns;
      }, JSON.stringify({ messages, turns }));

      await page.goto(`http://127.0.0.1:${addr.port}/`);
      await page.locator('.flow-exchange[data-settled="true"]').nth(19).waitFor();

      const settledAnswerIds = messages.filter((m) => m.role === 'assistant').map((m) => m.id);
      assert.equal(settledAnswerIds.length, 20);

      // Baseline: each settled exchange rendered exactly once.
      const beforeCounts = await page.evaluate(() => ({
        ...(window as unknown as { __renderCounts: Record<string, number> }).__renderCounts,
      }));
      for (const id of settledAnswerIds) {
        assert.equal(beforeCounts[id], 1, `initial render count for ${id} should be 1`);
      }

      // Advance catalogRevision 10 consecutive times with brand-new inline callbacks and cloned arrays.
      for (let tick = 1; tick <= 10; tick += 1) {
        await page.evaluate(() => {
          (window as unknown as { __bumpCatalogRevision: () => void }).__bumpCatalogRevision();
        });
        await page.locator(`[data-catalog-rev="${tick}"]`).waitFor();
      }

      const afterCatalogCounts = await page.evaluate(() => ({
        ...(window as unknown as { __renderCounts: Record<string, number> }).__renderCounts,
      }));
      for (const id of settledAnswerIds) {
        assert.equal(
          afterCatalogCounts[id],
          1,
          `settled exchange ${id} must have 0 re-renders across 10 catalogRevision bumps (got ${afterCatalogCounts[id] - 1})`,
        );
      }

      // Stream 5 incremental deltas onto a new 21st live exchange.
      let afterFirstDeltaCounts: Record<string, number> = {};
      for (let step = 1; step <= 5; step += 1) {
        await page.evaluate((delta: string) => {
          (window as unknown as { __streamTailDelta: (text: string) => void }).__streamTailDelta(
            delta,
          );
        }, `Streaming chunk ${step}...`);
        await page.getByText(`Streaming chunk ${step}...`).waitFor();
        if (step === 1) {
          afterFirstDeltaCounts = await page.evaluate(() => ({
            ...(window as unknown as { __renderCounts: Record<string, number> }).__renderCounts,
          }));
        }
      }

      const afterStreamCounts = await page.evaluate(() => ({
        ...(window as unknown as { __renderCounts: Record<string, number> }).__renderCounts,
      }));
      // Exchanges 1..19 never change at all -> 0 re-renders across the entire stream.
      for (const id of settledAnswerIds.slice(0, -1)) {
        assert.equal(
          afterStreamCounts[id],
          1,
          `settled exchange ${id} must have 0 re-renders while tail exchange streams (got ${afterStreamCounts[id] - 1})`,
        );
      }
      // Once exchange 21 is mounted (updating exchange 20's lastInput flag once), ALL 20 settled
      // exchanges must incur 0 re-renders across all subsequent streaming deltas (steps 2..5).
      for (const id of settledAnswerIds) {
        assert.equal(
          afterStreamCounts[id],
          afterFirstDeltaCounts[id],
          `settled exchange ${id} must have 0 re-renders across streaming deltas 2..5`,
        );
      }
      assert.equal(
        afterStreamCounts['live-answer'],
        5,
        'live tail exchange should render each delta',
      );
    } finally {
      await browser?.close();
      server.close();
    }
  },
);

test(
  'Web app avoids redundant usage badge requests on unrelated catalog updates and scrolls 250-message sessions smoothly across viewports and themes',
  { timeout: 90_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'pier-web-perf-e2e-'));
    const longSessionId = '11111111-1111-4111-8111-111111111111';
    const otherSessionId = '22222222-2222-4222-8222-222222222222';
    const { messages: longMessages, turns: longTurns } = buildLongTranscript(20);
    assert.ok(longMessages.length >= 240, `expected >= 240 messages, got ${longMessages.length}`);

    const longSession: NativeSession = {
      nativeId: longSessionId,
      title: 'Long 250-message session',
      cwd: state,
      updatedAt: '2026-12-20T10:30:00.000Z',
      activity: { state: 'idle' },
    };
    const otherSession: NativeSession = {
      nativeId: otherSessionId,
      title: 'Unrelated background session',
      cwd: state,
      updatedAt: '2026-12-20T10:25:00.000Z',
      activity: { state: 'idle' },
    };

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [{ ...longSession }, { ...otherSession }];
      },
      async lookup(id) {
        return id === otherSessionId ? { ...otherSession } : { ...longSession };
      },
      async read(id) {
        if (id === otherSessionId) {
          return {
            session: { ...otherSession },
            access: { mode: 'reply' },
            turns: [{ id: 'other-t1', status: 'completed', durationMs: 1000 }],
            messages: [
              {
                id: 'other-u1',
                turnId: 'other-t1',
                role: 'user',
                text: 'Quick ping',
                at: '2026-12-20T10:25:00.000Z',
              },
              {
                id: 'other-a1',
                turnId: 'other-t1',
                role: 'assistant',
                phase: 'final_answer',
                text: 'Second session loaded cleanly.',
                at: '2026-12-20T10:25:01.000Z',
              },
            ],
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

    const service = new PierService([{ source: 'perf-web', adapter }], () => true);
    const journal = new SendJournal(state);
    const rawEvents = new EventStore(state);
    const events = asEventStorage(rawEvents);
    const server = buildServer({
      service,
      journal,
      events,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
      plugins: [
        createUsagePlugin({
          disableAutoDiscovery: true,
          disableStartupScan: true,
          runtimeRoots: [],
        }),
      ],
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

      const cases: Array<{ width: number; height: number; theme: 'light' | 'dark' }> = [
        { width: 1440, height: 900, theme: 'light' },
        { width: 1440, height: 900, theme: 'dark' },
        { width: 390, height: 844, theme: 'light' },
        { width: 390, height: 844, theme: 'dark' },
      ];

      for (const tc of cases) {
        const context = await browser.newContext({
          viewport: { width: tc.width, height: tc.height },
          colorScheme: tc.theme,
        });
        const page: Page = await context.newPage();
        page.setDefaultTimeout(12_000);
        const pageErrors: string[] = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));

        let usageRequestsAfterBaseline = 0;
        let trackingUsage = false;
        page.on('request', (req) => {
          if (!trackingUsage) return;
          const url = req.url();
          if (url.includes('/quota-attribution') || url.includes('/plugins/usage/')) {
            usageRequestsAfterBaseline += 1;
          }
        });

        await page.goto(origin + '/#token=' + encodeURIComponent(journal.token));
        const longRow = page
          .getByTestId('session-row')
          .filter({ hasText: 'Long 250-message session' });
        await longRow.waitFor();
        await longRow.click();

        const transcript = page.getByTestId('transcript');
        await transcript.getByText('EXCHANGE_MARKER_20').waitFor();

        // Wait briefly for initial usage badge fetches to settle.
        await page.waitForTimeout(400);

        // Verify settled exchanges are marked without paint clipping that would cut off floating actions.
        const settledLayout = await transcript
          .locator('.flow-exchange[data-settled="true"]')
          .first()
          .evaluate((el) => {
            const style = getComputedStyle(el);
            return {
              settled: el.getAttribute('data-settled'),
              contentVisibility: style.contentVisibility,
            };
          });
        assert.equal(settledLayout.settled, 'true');
        assert.notEqual(
          settledLayout.contentVisibility,
          'auto',
          `${tc.width}x${tc.height} ${tc.theme}: settled exchange must not clip floating actions via content-visibility: auto`,
        );

        // Install DOM MutationObserver on settled exchanges, then trigger 10 unrelated catalog updates.
        await page.evaluate(() => {
          const nodes = document.querySelectorAll('.flow-exchange[data-settled="true"]');
          (window as unknown as { __settledMutations: number }).__settledMutations = 0;
          const observer = new MutationObserver((records) => {
            (window as unknown as { __settledMutations: number }).__settledMutations +=
              records.length;
          });
          for (const node of nodes) {
            observer.observe(node, {
              attributes: true,
              childList: true,
              subtree: true,
              characterData: true,
            });
          }
          (window as unknown as { __settledObserver: MutationObserver }).__settledObserver =
            observer;
        });

        trackingUsage = true;
        usageRequestsAfterBaseline = 0;

        for (let rev = 1; rev <= 10; rev += 1) {
          otherSession.updatedAt = new Date(Date.UTC(2026, 11, 20, 11, 0, rev)).toISOString();
          otherSession.title = `Unrelated background session rev ${rev}`;
          await events.catalog(await service.list(), () => true, ['codex'], {
            mode: 'reconcile',
            request: rev + 10,
          });
        }
        // Wait past SDK coalescing window so any spurious catalog refresh settles.
        await page.waitForTimeout(600);
        trackingUsage = false;

        const settledMutations = await page.evaluate(() => {
          (
            window as unknown as { __settledObserver?: MutationObserver }
          ).__settledObserver?.disconnect();
          return (window as unknown as { __settledMutations: number }).__settledMutations;
        });
        assert.equal(
          usageRequestsAfterBaseline,
          0,
          `${tc.width}x${tc.height} ${tc.theme}: unrelated catalog updates must trigger 0 usage badge requests (got ${usageRequestsAfterBaseline})`,
        );
        assert.equal(
          settledMutations,
          0,
          `${tc.width}x${tc.height} ${tc.theme}: settled exchanges must incur 0 DOM mutations on unrelated catalog updates (got ${settledMutations})`,
        );

        // Verify smooth scroll across the 250-message transcript and text selection on a settled exchange.
        const scrollResult = await transcript.evaluate(async (el) => {
          const maxScroll = el.scrollHeight - el.clientHeight;
          el.scrollTop = 0;
          await new Promise((r) => requestAnimationFrame(r));
          const atTop = el.scrollTop;
          const midTarget = Math.floor(maxScroll / 2);
          el.scrollTop = midTarget;
          await new Promise((r) => requestAnimationFrame(r));
          const atMid = el.scrollTop;
          el.scrollTop = maxScroll;
          await new Promise((r) => requestAnimationFrame(r));
          const atBottom = el.scrollTop;
          return { maxScroll, atTop, atMid, atBottom };
        });
        assert.ok(
          scrollResult.maxScroll > 200,
          `${tc.width}x${tc.height} ${tc.theme}: long transcript must be scrollable`,
        );
        assert.ok(scrollResult.atTop <= 5, 'scrollTop should reach top');
        assert.ok(
          scrollResult.atBottom >= scrollResult.maxScroll - 20,
          'scrollTop should reach bottom',
        );

        // Verify anchor scrollIntoView works cleanly with content-visibility: auto.
        const anchorVisible = await transcript
          .locator('.flow-exchange[data-settled="true"]')
          .first()
          .evaluate((el) => {
            el.scrollIntoView({ block: 'start' });
            const rect = el.getBoundingClientRect();
            return rect.height > 0;
          });
        assert.equal(
          anchorVisible,
          true,
          'anchor jump into settled exchange must lay out with non-zero height',
        );

        // Verify text selection inside a settled exchange works.
        const selectedText = await transcript
          .locator('.flow-exchange[data-settled="true"]')
          .first()
          .evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
            const text = sel?.toString() ?? '';
            sel?.removeAllRanges();
            return text;
          });
        assert.ok(selectedText.length > 10, 'text selection inside settled exchange must work');

        // Click to switch to the second session and verify responsive switch.
        const otherRow = page
          .getByTestId('session-row')
          .filter({ hasText: 'Unrelated background session' });
        if (tc.width <= 640) {
          const backBtn = page.getByRole('button', { name: /返回|Back/i }).first();
          if (await backBtn.isVisible().catch(() => false)) {
            await backBtn.click();
          } else {
            await page.goBack();
          }
        }
        await otherRow.waitFor();
        await otherRow.click();
        await transcript.getByText('Second session loaded cleanly.').waitFor();

        assert.deepEqual(
          pageErrors,
          [],
          `${tc.width}x${tc.height} ${tc.theme}: expected 0 page errors`,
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
