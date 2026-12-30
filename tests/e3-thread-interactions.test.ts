import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import {
  formatMentionEnvelope,
  historyLimits,
  PierError,
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
  type TurnSummary,
} from '../packages/core/src/index.ts';
import { pluginProtocolVersion, type PierPlugin } from '../packages/core/src/plugin.ts';
import { createHubStorage, createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { createSuccessionPlugin } from '../plugins/succession/src/index.ts';

const WEB_ROOT = resolve('apps/web/dist');
const CHROMIUM_EXEC = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;

function createPng(w: number, h: number, rgb: readonly [number, number, number]): Buffer {
  const crc32 = (b: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i += 1) {
      c ^= b[i]!;
      for (let j = 0; j < 8; j += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    const crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const raw = Buffer.alloc((1 + w * 4) * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const p = y * (1 + w * 4) + 1 + x * 4;
      raw[p] = rgb[0];
      raw[p + 1] = rgb[1];
      raw[p + 2] = rgb[2];
      raw[p + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

async function openPage(
  browser: Browser,
  opts: { width: number; height: number; theme: 'light' | 'dark'; touch?: boolean },
) {
  const context = await browser.newContext({
    viewport: { width: opts.width, height: opts.height },
    colorScheme: opts.theme,
    locale: 'zh-CN',
    ...(opts.touch ? { hasTouch: true, isMobile: true } : {}),
  });
  await context.addInitScript((mode: string) => {
    localStorage.setItem('ai-pier.theme', mode);
    localStorage.setItem('ai-pier.locale', 'zh');
    localStorage.setItem('ai-pier.editor-markdown', '0');
    const copied: string[] = [];
    const pluginHits: Array<{ ids: string[]; text: string }> = [];
    (window as unknown as { __copied?: string[] }).__copied = copied;
    (window as unknown as { __pluginHits?: typeof pluginHits }).__pluginHits = pluginHits;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
  }, opts.theme);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  return { context, page, pageErrors };
}

async function assertNoOverflow(page: Page, label: string) {
  const dx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(dx <= 1, `${label}: horizontal overflow ${dx}px`);
}

async function assertElementHit(page: Page, locator: Locator, label: string) {
  await locator.waitFor({ state: 'visible' });
  const box = await locator.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, `${label}: missing bounding box`);
  const vp = page.viewportSize()!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  assert.ok(
    cx >= 0 && cx <= vp.width && cy >= 0 && cy <= vp.height,
    `${label}: (${cx.toFixed(1)}, ${cy.toFixed(1)}) outside ${vp.width}x${vp.height}`,
  );
  const hit = await locator.evaluate(
    (el, pt) => {
      const top = document.elementFromPoint(pt.x, pt.y);
      return {
        matched: Boolean(top && (top === el || el.contains(top) || top.contains(el))),
        topTag: top ? `${top.tagName.toLowerCase()}.${top.className}` : 'null',
      };
    },
    { x: cx, y: cy },
  );
  assert.equal(hit.matched, true, `${label}: elementFromPoint blocked by ${hit.topTag}`);
}

async function triggerLongPress(page: Page, locator: Locator, durationMs = 520) {
  const box = await locator.boundingBox();
  const vp = page.viewportSize()!;
  assert.ok(box && box.width > 0 && box.height > 0, 'long-press target has no box');
  const x = Math.max(16, Math.min(vp.width - 16, box.x + Math.min(box.width / 2, 120)));
  const y = Math.max(100, Math.min(vp.height - 120, Math.max(box.y, 100) + 28));
  await locator.evaluate(
    async (el, pt) => {
      const init: PointerEventInit = {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: pt.x,
        clientY: pt.y,
      };
      el.dispatchEvent(new PointerEvent('pointerdown', init));
      await new Promise((r) => setTimeout(r, pt.ms));
      el.dispatchEvent(new PointerEvent('pointerup', init));
    },
    { x, y, ms: durationMs },
  );
}

const activeTab = (page: Page, id: string) =>
  page.locator(
    `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${id}"][data-active="true"]`,
  );

test(
  'E3-01: Multi-entry flat drawer (Matters->B, Markdown->C, @mention->D, plugin->E & Succession history->E), tab dedupe, main scroll/draft/URL preservation, forbidden target zero leak',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e3-01-'));
    const filesDir = join(root, 'workspace');
    const stateDir = join(root, 'state');
    await mkdir(filesDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    const now = Date.now();
    const meta = (id: string, title: string, idx: number): [string, NativeSession] => [
      id,
      {
        nativeId: id,
        cwd: filesDir,
        title,
        updatedAt: new Date(now - idx * 10_000).toISOString(),
        activity: { state: 'idle' },
      },
    ];
    const sessions = new Map<string, NativeSession>([
      meta('s-a', 'Main Session A', 0),
      meta('s-b', 'Worker Session B', 1),
      meta('s-c', 'Markdown Session C', 2),
      meta('s-d', 'Mention Session D', 3),
      meta('s-e', 'Successor Session E', 4),
      meta('s-f', 'Restricted Session F', 5),
    ]);

    let ids = { a: '', b: '', c: '', d: '', e: '', f: '' };
    const longA: Message[] = Array.from({ length: 28 }, (_, i) => ({
      id: `a-m-${i}`,
      turnId: `a-t-${Math.floor(i / 2)}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `Main A line ${i}: ${'Scroll stability paragraph. '.repeat(4)}`,
      at: new Date(now - (30 - i) * 1000).toISOString(),
    }));
    const adapter: Adapter = {
      agent: 'codex',
      supportsPierMcp: true,
      async list() {
        return [...sessions.values()];
      },
      async lookup(id) {
        const s = sessions.get(id);
        if (!s) throw new PierError('session_not_found', 'Missing', 404);
        return s;
      },
      async read(id) {
        if (id === 's-f') throw new PierError('forbidden', 'Forbidden target', 403);
        const session = sessions.get(id)!;
        if (id === 's-a') return { session, access: { mode: 'reply' }, messages: longA };
        if (id === 's-b')
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              {
                id: 'b-1',
                turnId: 'tb-1',
                role: 'assistant',
                text: `See [Open C](#session=${encodeURIComponent(ids.c)}) or [Forbidden F](#session=${encodeURIComponent(ids.f)}).`,
              },
            ],
          };
        if (id === 's-c')
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              {
                id: 'c-1',
                turnId: 'tc-1',
                role: 'user',
                text: formatMentionEnvelope('Ask @Mention Session D.', [
                  {
                    sessionId: ids.d,
                    title: 'Mention Session D',
                    agent: 'codex',
                    hasSummary: false,
                  },
                ]),
              },
            ],
          };
        if (id === 's-d')
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              {
                id: 'd-1',
                turnId: 'td-1',
                role: 'assistant',
                text: `Back [Reopen B](#session=${encodeURIComponent(ids.b)})`,
              },
            ],
          };
        return {
          session,
          access: { mode: 'reply' },
          messages: [{ id: 'e-1', turnId: 'te-1', role: 'assistant', text: 'Successor E ready.' }],
        };
      },
      async create() {
        return { nativeId: 's-e', turnId: 'te-create' };
      },
      async send(nativeId) {
        return { nativeId };
      },
    };

    const probeFile = join(root, 'preview-probe.mjs');
    await writeFile(
      probeFile,
      `export function register(host) {
  return host.registerSlot('thread.top', (c) => {
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.testid = 'e3-plugin-preview-e'; b.textContent = 'Preview E';
    b.onclick = () => host.previewSession?.(window.__e3TargetE);
    c.appendChild(b);
    return { update() {}, dispose() { c.textContent = ''; } };
  });
}`,
    );
    const probePlugin: PierPlugin = {
      protocolVersion: pluginProtocolVersion,
      id: 'e3-preview-probe',
      name: 'Preview Probe',
      web: { entryFile: probeFile },
    };
    const hub = await createPierHub({
      stateDir,
      storage: createHubStorage({ stateDir, name: 'e3-01', env: {} }),
      plugins: [
        createMattersPlugin({ coalesceMs: 20 }),
        createSuccessionPlugin({ sweepIntervalMs: 60_000 }),
        probePlugin,
      ],
      bindings: [{ source: 'e3-01', adapter }],
      webRoot: WEB_ROOT,
    });
    t.after(() => hub.close());

    const byNative = new Map((await hub.service.list()).sessions.map((s) => [s.nativeId, s.id]));
    ids = {
      a: byNative.get('s-a')!,
      b: byNative.get('s-b')!,
      c: byNative.get('s-c')!,
      d: byNative.get('s-d')!,
      e: byNative.get('s-e')!,
      f: byNative.get('s-f')!,
    };
    const baseUrl = await hub.listen();
    const api = new PierClient({ baseUrl, token: hub.masterToken });
    const matters = new MattersClient(api);
    const m = await matters.createMatter({ title: 'Flat Drawer Matter' });
    await matters.assignSessionMatter(m.id, {
      sessionId: ids.a,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(m.id, { sessionId: ids.b, role: 'member' });
    const del = await matters.createDelegation({
      matterId: m.id,
      supervisorSessionId: ids.a,
      childSessionId: ids.b,
      goal: 'Hop to B',
    });
    await matters.updateDelegation(del.id, {
      status: 'needs-human',
      escalation: {
        reason: 'Review B',
        options: ['Approve'],
        raisedBy: ids.b,
        raisedAt: new Date(now).toISOString(),
      },
    });

    const m2 = await matters.createMatter({ title: 'Succession Group' });
    await matters.assignSessionMatter(m2.id, {
      sessionId: ids.d,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await api.requestJson('/api/plugins/succession/policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ distillBeforeCutover: false }),
    });
    const trig = await api.requestJson<{ proposal: { status: string; toSessionId?: string } }>(
      `/api/plugins/succession/sessions/${encodeURIComponent(ids.d)}/trigger`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ distillBeforeCutover: false }),
      },
    );
    assert.equal(trig.proposal.status, 'completed');
    assert.equal(trig.proposal.toSessionId, ids.e);

    const browser = await chromium.launch({ executablePath: CHROMIUM_EXEC });
    t.after(() => browser.close());

    for (const theme of ['light', 'dark'] as const) {
      const { context, page, pageErrors } = await openPage(browser, {
        width: 1440,
        height: 900,
        theme,
      });
      await page.addInitScript((targetE: string) => {
        (window as unknown as { __e3TargetE?: string }).__e3TargetE = targetE;
      }, ids.e);
      await page.goto(
        `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(ids.a)}`,
      );
      await page.getByTestId('thread-title').getByText('Main Session A').waitFor();

      const mainComposer = page.getByTestId('reply-input').first();
      await mainComposer.fill(`Draft kept in A (${theme})`);
      const mainTranscript = page.locator('main.thread [data-testid="transcript"]').first();
      const scrollBefore = await mainTranscript.evaluate((el) => {
        el.scrollTop = 260;
        return el.scrollTop;
      });
      assert.ok(scrollBefore > 100);

      // A -> Matters(B) -> Markdown(C) -> @mention(D) -> plugin preview(E), then reopen B
      await page.getByTestId('escalation-child-link').click();
      await activeTab(page, ids.b).waitFor();
      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'Open C' })
        .click();
      await activeTab(page, ids.c).waitFor();
      await page
        .locator('.pier-side-pane [data-testid="message-mention"]')
        .filter({ hasText: '@Mention Session D' })
        .click();
      await activeTab(page, ids.d).waitFor();
      await page.getByTestId('e3-plugin-preview-e').first().click();
      await activeTab(page, ids.e).waitFor();

      assert.equal(await page.locator('.pier-side-pane').count(), 1);
      assert.equal(await page.locator('.pier-side-pane .pier-side-pane').count(), 0);
      assert.equal(await page.locator('.pier-side-pane [data-testid="side-pane-tab"]').count(), 4);

      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.d}"] button[role="tab"]`,
        )
        .click();
      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'Reopen B' })
        .click();
      await activeTab(page, ids.b).waitFor();
      assert.equal(await page.locator('.pier-side-pane [data-testid="side-pane-tab"]').count(), 4);

      assert.ok(page.url().includes(`session=${encodeURIComponent(ids.a)}`));
      assert.equal(await mainComposer.inputValue(), `Draft kept in A (${theme})`);
      assert.ok(
        Math.abs((await mainTranscript.evaluate((el) => el.scrollTop)) - scrollBefore) <= 2,
      );

      // Forbidden F shows error, leaks zero content, preserves main A
      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'Forbidden F' })
        .click();
      await activeTab(page, ids.f).waitFor();
      await page
        .locator('.pier-side-pane [data-testid="side-pane-panel"][data-active="true"]')
        .locator('[role="alert"], .standby')
        .first()
        .waitFor();
      assert.ok(!(await page.locator('body').innerText()).includes('SECRET_FORBIDDEN'));
      assert.ok(page.url().includes(`session=${encodeURIComponent(ids.a)}`));

      // Succession HistorySection opens E cleanly
      await page.goto(`${baseUrl}/?view=plugins#token=${encodeURIComponent(hub.masterToken)}`);
      await page
        .getByTestId('plugin-succession')
        .getByRole('button', { name: /配置|Configure/ })
        .click();
      await page
        .getByTestId('succession-history')
        .getByRole('button', { name: /查看接班主控|Open successor/ })
        .first()
        .click();
      await page.getByTestId('thread-title').getByText('Successor Session E').waitFor();
      assert.ok(page.url().includes(`session=${encodeURIComponent(ids.e)}`));

      await assertNoOverflow(page, `e3-01-${theme}`);
      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  },
);

test(
  'E3-02: 390px mobile drawer stack (Light & Dark): revisit B, close middle tab C, overflow sheet, Back closes sheet then deduplicated stack across 390<->1440 resize',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e3-02-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const now = Date.now();
    const sessions = new Map<string, NativeSession>(
      (['m-a', 'm-b', 'm-c', 'm-d', 'm-e'] as const).map((id, i) => [
        id,
        {
          nativeId: id,
          cwd: root,
          title: `Mobile ${id.toUpperCase()}`,
          updatedAt: new Date(now - i * 5000).toISOString(),
          activity: { state: 'idle' },
        },
      ]),
    );
    let ids = { a: '', b: '', c: '', d: '', e: '' };
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [...sessions.values()];
      },
      async lookup(id) {
        return sessions.get(id)!;
      },
      async read(id) {
        const text =
          id === 'm-a'
            ? `Go [B](#session=${encodeURIComponent(ids.b)})`
            : id === 'm-b'
              ? `Go [C](#session=${encodeURIComponent(ids.c)})`
              : id === 'm-c'
                ? formatMentionEnvelope('Check @Mobile M-D', [
                    { sessionId: ids.d, title: 'Mobile M-D', agent: 'codex', hasSummary: false },
                  ])
                : id === 'm-d'
                  ? `Go [E](#session=${encodeURIComponent(ids.e)})`
                  : `Back [B](#session=${encodeURIComponent(ids.b)})`;
        return {
          session: sessions.get(id)!,
          access: { mode: 'reply' },
          messages: [
            { id: `${id}-1`, turnId: `t-${id}`, role: id === 'm-c' ? 'user' : 'assistant', text },
          ],
        };
      },
      async send(nativeId) {
        return { nativeId };
      },
    };
    const hub = await createPierHub({
      stateDir: join(root, 'state'),
      plugins: [],
      bindings: [{ source: 'e3-02', adapter }],
      webRoot: WEB_ROOT,
    });
    t.after(() => hub.close());
    const byNative = new Map((await hub.service.list()).sessions.map((s) => [s.nativeId, s.id]));
    ids = {
      a: byNative.get('m-a')!,
      b: byNative.get('m-b')!,
      c: byNative.get('m-c')!,
      d: byNative.get('m-d')!,
      e: byNative.get('m-e')!,
    };
    const baseUrl = await hub.listen();
    const browser = await chromium.launch({ executablePath: CHROMIUM_EXEC });
    t.after(() => browser.close());

    for (const theme of ['light', 'dark'] as const) {
      const { context, page, pageErrors } = await openPage(browser, {
        width: 390,
        height: 844,
        theme,
        touch: true,
      });
      await page.goto(`${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}`);
      await page.getByTestId('session-row').filter({ hasText: 'Mobile M-A' }).click();
      await page.getByTestId('thread-title').getByText('Mobile M-A').waitFor();
      const mainComposer = page.getByTestId('reply-input').first();
      await mainComposer.fill(`Draft A (${theme})`);

      await page.getByTestId('session-markdown-link').filter({ hasText: 'B' }).click();
      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'C' })
        .click();
      await page
        .locator('.pier-side-pane [data-testid="message-mention"]')
        .filter({ hasText: '@Mobile M-D' })
        .click();
      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'E' })
        .click();
      await activeTab(page, ids.e).waitFor();
      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'B' })
        .click();
      await activeTab(page, ids.b).waitFor();
      assert.equal(await page.locator('.pier-side-pane [data-testid="side-pane-tab"]').count(), 4);

      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.c}"] [data-testid="side-pane-tab-close"]`,
        )
        .click();
      assert.equal(await page.locator('.pier-side-pane [data-testid="side-pane-tab"]').count(), 3);
      await activeTab(page, ids.b).waitFor();
      await page.waitForTimeout(120);

      await page.getByTestId('side-pane-tabs-trigger').click();
      await page.getByTestId('side-pane-tabs-sheet').waitFor({ state: 'visible' });
      await assertNoOverflow(page, `e3-02-${theme}-sheet`);
      await page.goBack();
      await page.getByTestId('side-pane-tabs-sheet').waitFor({ state: 'hidden' });
      await activeTab(page, ids.b).waitFor();

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator('.pier-side-pane[data-mode="docked"]').waitFor();
      assert.equal(await page.locator('.pier-side-pane').count(), 1);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('.pier-side-pane[data-mode="drawer"]').waitFor();
      assert.equal(await page.locator('.pier-side-pane [data-testid="side-pane-tab"]').count(), 3);
      await page.waitForTimeout(120);

      await page.goBack();
      await activeTab(page, ids.e).waitFor();
      await page.goBack();
      await activeTab(page, ids.d).waitFor();
      await page.goBack();
      await page.locator('.pier-side-pane').waitFor({ state: 'detached' });
      assert.ok(page.url().includes(`session=${encodeURIComponent(ids.a)}`));
      assert.equal(await mainComposer.inputValue(), `Draft A (${theme})`);
      await page.goBack();
      await page.waitForFunction(() => !location.hash.includes('session='));

      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  },
);

test(
  'E3-03: 260-turn history hover/long-press at top, near-bottom, bottom & tall message with elementFromPoint hit verification and real Copy/Quote/Forward/Multi-select/Plugin actions',
  { timeout: 150_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e3-03-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const totalTurns = 260;
    const baseMs = Date.parse('2026-12-20T08:00:00.000Z');
    const turns: TurnSummary[] = [];
    const messages: Message[] = [];
    for (let i = 0; i < totalTurns; i += 1) {
      const tid = `turn-${i}`;
      const uAt = new Date(baseMs + i * 60_000).toISOString();
      const aAt = new Date(baseMs + i * 60_000 + 20_000).toISOString();
      turns.push({ id: tid, status: 'completed', startedAt: uAt, completedAt: aAt });
      const body =
        i === totalTurns - 2
          ? Array.from(
              { length: 42 },
              (_, n) => `TALL_MSG_LINE_${n}: Long architecture note for tall hover/hit check.`,
            ).join('\n\n')
          : `ANSWER_MARKER_${i}: Verified response body for turn ${i}.`;
      messages.push(
        { id: `u-${i}`, turnId: tid, role: 'user', text: `USER_PROMPT_${i}`, at: uAt },
        { id: `a-${i}`, turnId: tid, role: 'assistant', text: body, at: aAt },
      );
    }

    const longSession: NativeSession = {
      nativeId: 'long-260',
      cwd: root,
      title: 'Long 260-Turn Session',
      updatedAt: new Date(baseMs + totalTurns * 60_000).toISOString(),
      activity: { state: 'idle' },
    };
    const targetSession: NativeSession = {
      nativeId: 'fwd-target',
      cwd: root,
      title: 'Forward Receiver',
      updatedAt: new Date(baseMs + 1000).toISOString(),
      activity: { state: 'idle' },
    };
    const forwarded: Array<{ nativeId: string; text: string }> = [];
    const slice = (from: number, to: number) => {
      const st = turns.slice(from, to);
      const set = new Set(st.map((x) => x.id));
      return { turns: st, messages: messages.filter((m) => m.turnId && set.has(m.turnId)) };
    };
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [longSession, targetSession];
      },
      async lookup(id) {
        return id === 'long-260' ? longSession : targetSession;
      },
      async read(id, opts) {
        if (id === 'fwd-target')
          return {
            session: targetSession,
            access: { mode: 'reply' },
            messages: [{ id: 'ft-1', turnId: 'ft-t1', role: 'assistant', text: 'Ready.' }],
          };
        const startIdx = Math.max(
          0,
          turns.length - Math.max(opts?.recentTurns ?? historyLimits.recentTurns, 18),
        );
        return {
          session: longSession,
          access: { mode: 'reply' },
          ...slice(startIdx, turns.length),
          history: { before: String(startIdx) },
        };
      },
      async readHistory(_id, req) {
        const before = Number(req.before);
        const startIdx = Math.max(0, before - req.turns);
        return {
          source: { nativeId: longSession.nativeId, cwd: longSession.cwd },
          ...slice(startIdx, before),
          ...(startIdx > 0 && { history: { before: String(startIdx) } }),
        };
      },
      async send(nativeId, text) {
        forwarded.push({ nativeId, text });
        return { nativeId };
      },
    };

    const actionFile = join(root, 'e3-msg-action.mjs');
    await writeFile(
      actionFile,
      `export function register(host) {
  host.registerMessageActionProvider((ctx) => [{
    id: 'e3-host-probe', label: ctx.isEn ? 'Probe' : '探针记录',
    onSelect: async () => { window.__pluginHits?.push({ ids: ctx.excerpts.flatMap((e) => e.messageIds), text: ctx.excerpts.map((e) => e.text).join('\\n') }); },
  }]);
}`,
    );
    const hub = await createPierHub({
      stateDir: join(root, 'state'),
      plugins: [
        {
          protocolVersion: pluginProtocolVersion,
          id: 'e3-action-probe',
          name: 'Action Probe',
          web: { entryFile: actionFile },
        },
      ],
      bindings: [{ source: 'e3-03', adapter }],
      webRoot: WEB_ROOT,
    });
    t.after(() => hub.close());
    const listed = (await hub.service.list()).sessions;
    const longId = listed.find((s) => s.nativeId === 'long-260')!.id;
    const targetId = listed.find((s) => s.nativeId === 'fwd-target')!.id;
    const baseUrl = await hub.listen();
    const browser = await chromium.launch({ executablePath: CHROMIUM_EXEC });
    t.after(() => browser.close());

    for (const theme of ['light', 'dark'] as const) {
      forwarded.length = 0;
      const { context, page, pageErrors } = await openPage(browser, {
        width: 1440,
        height: 900,
        theme,
      });
      await page.goto(
        `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(longId)}`,
      );
      const transcript = page.getByTestId('transcript');
      await transcript.locator(`[data-message-id="a-${totalTurns - 1}"]`).waitFor();
      await transcript.evaluate((el) => {
        el.scrollTop = 0;
      });
      await transcript.locator(`[data-message-id="a-${totalTurns - 20}"]`).waitFor();

      // 1) Top message (post-prepend): elementFromPoint + Copy + Plugin action
      const topMsg = transcript.locator(`[data-message-id="a-${totalTurns - 20}"]`);
      await topMsg.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await topMsg.hover();
      await assertElementHit(page, topMsg.getByTestId('message-action-copy'), `top-copy-${theme}`);
      await topMsg.getByTestId('message-action-copy').click();
      await page.waitForFunction(
        () => ((window as unknown as { __copied?: string[] }).__copied?.length ?? 0) >= 1,
      );
      assert.ok(
        (
          await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1))
        )?.includes(`ANSWER_MARKER_${totalTurns - 20}`),
      );

      await topMsg.hover();
      await assertElementHit(
        page,
        topMsg.getByTestId('message-action-plugin-e3-host-probe'),
        `top-plugin-${theme}`,
      );
      await topMsg.getByTestId('message-action-plugin-e3-host-probe').click();
      await page.waitForFunction(
        () => ((window as unknown as { __pluginHits?: unknown[] }).__pluginHits?.length ?? 0) >= 1,
      );
      assert.deepEqual(
        (
          await page.evaluate(() =>
            (window as unknown as { __pluginHits: Array<{ ids: string[] }> }).__pluginHits.at(-1),
          )
        )?.ids,
        [`a-${totalTurns - 20}`],
      );

      // 2) Near-bottom message (bottom edge flush with transcript bottom): elementFromPoint stays above composer
      const nearBot = transcript.locator(`[data-message-id="a-${totalTurns - 8}"]`);
      await nearBot.evaluate((el) => el.scrollIntoView({ block: 'end' }));
      await nearBot.hover();
      await assertElementHit(
        page,
        nearBot.getByTestId('message-action-copy'),
        `near-bottom-copy-${theme}`,
      );

      // 3) Tall message (> viewport height): sticky action bar stays reachable + Quote works
      const tallMsg = transcript.locator(`[data-message-id="a-${totalTurns - 2}"]`);
      await tallMsg.evaluate((el) => {
        const scroller = el.closest('[data-testid="transcript"]') as HTMLElement;
        scroller.scrollTop +=
          el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 220;
      });
      await tallMsg.hover({ position: { x: 80, y: 260 } });
      await assertElementHit(
        page,
        tallMsg.getByTestId('message-action-quote'),
        `tall-quote-${theme}`,
      );
      await tallMsg.getByTestId('message-action-quote').click();
      await page.waitForFunction(() =>
        (
          document.querySelector<HTMLTextAreaElement>('[data-testid="reply-input"]')?.value ?? ''
        ).includes('TALL_MSG_LINE_0'),
      );

      // 4) Bottom-most message: Forward + Multi-select
      await transcript.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      const bottomMsg = transcript.locator(`[data-message-id="a-${totalTurns - 1}"]`);
      await bottomMsg.hover();
      await assertElementHit(
        page,
        bottomMsg.getByTestId('message-action-forward'),
        `bottom-fwd-${theme}`,
      );
      await bottomMsg.getByTestId('message-action-forward').click();
      const modal = page.getByTestId('forward-message-modal');
      await modal
        .locator(`[data-testid="forward-session-option"][data-session-id="${targetId}"]`)
        .click();
      await modal.getByTestId('forward-send-btn').click();
      await modal.waitFor({ state: 'hidden' });
      assert.equal(forwarded.length, 1);
      assert.ok(forwarded[0]!.text.includes(`ANSWER_MARKER_${totalTurns - 1}`));

      await bottomMsg.hover();
      await assertElementHit(
        page,
        bottomMsg.getByTestId('message-action-select'),
        `bottom-select-${theme}`,
      );
      await bottomMsg.getByTestId('message-action-select').click();
      await page
        .locator(`[data-message-id="u-${totalTurns - 1}"] [data-testid="message-select-checkbox"]`)
        .click();
      assert.equal(await page.getByTestId('multi-select-count').innerText(), '已选 2 条');
      await page.getByTestId('multi-select-cancel').click();
      await assertNoOverflow(page, `e3-03-desktop-${theme}`);
      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    for (const theme of ['light', 'dark'] as const) {
      const { context, page, pageErrors } = await openPage(browser, {
        width: 390,
        height: 844,
        theme,
        touch: true,
      });
      await page.goto(
        `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(longId)}`,
      );
      const bottomMsg = page.locator(`[data-message-id="a-${totalTurns - 1}"]`);
      await bottomMsg.waitFor();
      await page.waitForTimeout(150);
      await triggerLongPress(page, bottomMsg);
      const sheet = page.getByTestId('message-action-sheet');
      await sheet.waitFor({ state: 'visible' });
      await assertElementHit(page, sheet.getByTestId('message-sheet-copy'), `mobile-copy-${theme}`);
      await sheet.getByTestId('message-sheet-copy').click();
      await sheet.waitFor({ state: 'hidden' });
      assert.ok(
        (
          await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1))
        )?.includes(`ANSWER_MARKER_${totalTurns - 1}`),
      );

      const tallMobile = page.locator(`[data-message-id="a-${totalTurns - 2}"]`);
      await tallMobile.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await page.waitForTimeout(150);
      await triggerLongPress(page, tallMobile);
      await sheet.waitFor({ state: 'visible' });
      await assertElementHit(
        page,
        sheet.getByTestId('message-sheet-quote'),
        `mobile-quote-${theme}`,
      );
      await sheet.getByTestId('message-sheet-quote').click();
      await sheet.waitFor({ state: 'hidden' });
      await page.waitForFunction(() =>
        (
          document.querySelector<HTMLTextAreaElement>('[data-testid="reply-input"]')?.value ?? ''
        ).includes('TALL_MSG_LINE_0'),
      );

      await page.getByTestId('transcript').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForTimeout(150);
      await triggerLongPress(page, bottomMsg);
      await sheet.waitFor({ state: 'visible' });
      await assertElementHit(
        page,
        sheet.getByTestId('message-sheet-plugin-e3-host-probe'),
        `mobile-plugin-${theme}`,
      );
      await sheet.getByTestId('message-sheet-plugin-e3-host-probe').click();
      await page.waitForFunction(
        () => ((window as unknown as { __pluginHits?: unknown[] }).__pluginHits?.length ?? 0) >= 1,
      );
      await assertNoOverflow(page, `e3-03-mobile-${theme}`);
      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  },
);

test(
  'E3-04: Prepend multiple pages during streaming deltas and delayed images keeps anchor <= 4px, preserves multi-select IDs/order/quote, and never jumps to bottom',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e3-04-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const totalTurns = 30;
    const baseMs = Date.parse('2026-12-22T08:00:00.000Z');
    const turns: TurnSummary[] = [];
    const messages: Message[] = [];
    for (let i = 0; i < totalTurns; i += 1) {
      const tid = `t-${i}`;
      const at = new Date(baseMs + i * 30_000).toISOString();
      turns.push({ id: tid, status: 'completed', startedAt: at, completedAt: at });
      messages.push({ id: `u-${i}`, turnId: tid, role: 'user', text: `Anchor prompt #${i}`, at });
      if (i === 18) {
        messages.push({
          id: `img-${i}`,
          turnId: tid,
          role: 'assistant',
          text: 'Delayed photo',
          at,
          presentation: {
            kind: 'attachment',
            mediaType: 'image/png',
            name: 'delayed.png',
            imageKey: 'c'.repeat(64),
          },
        });
      }
      messages.push({
        id: `a-${i}`,
        turnId: tid,
        role: 'assistant',
        text: `Anchor reply #${i}: ${'Stable reading block. '.repeat(6)}`,
        at,
      });
    }

    let publish: ((c: NativeChange) => void) | undefined;
    let liveText = '';
    let imgReadyRef: Promise<void> = Promise.resolve();
    const pngBytes = createPng(320, 240, [48, 96, 180]);
    const session: NativeSession = {
      nativeId: 'anchor-sess',
      cwd: root,
      title: 'Anchor Prepend',
      updatedAt: new Date(baseMs + totalTurns * 30_000).toISOString(),
      activity: { state: 'running', since: new Date().toISOString() },
    };
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [session];
      },
      async lookup() {
        return session;
      },
      async read(_id, opts) {
        const start = Math.max(
          0,
          turns.length - Math.max(opts?.recentTurns ?? historyLimits.recentTurns, 8),
        );
        const st = turns.slice(start);
        const set = new Set(st.map((x) => x.id));
        const base = messages.filter((m) => m.turnId && set.has(m.turnId));
        return {
          session,
          access: { mode: 'reply' },
          turns: st,
          messages: liveText
            ? [
                ...base,
                {
                  id: 'live-msg',
                  turnId: 't-live',
                  role: 'assistant',
                  text: liveText,
                  provisional: true,
                },
              ]
            : base,
          history: { before: String(start) },
        };
      },
      async readHistory(_id, req) {
        const before = Number(req.before);
        const start = Math.max(0, before - req.turns);
        const st = turns.slice(start, before);
        const set = new Set(st.map((x) => x.id));
        return {
          source: { nativeId: session.nativeId, cwd: session.cwd },
          turns: st,
          messages: messages.filter((m) => m.turnId && set.has(m.turnId)),
          ...(start > 0 && { history: { before: String(start) } }),
        };
      },
      async readImage() {
        await imgReadyRef;
        return pngBytes;
      },
      async send(nativeId) {
        return { nativeId };
      },
      async observe(fn) {
        publish = fn;
        return () => {
          publish = undefined;
        };
      },
    };

    const hub = await createPierHub({
      stateDir: join(root, 'state'),
      plugins: [],
      bindings: [{ source: 'e3-04', adapter }],
      webRoot: WEB_ROOT,
    });
    t.after(() => hub.close());
    const sid = (await hub.service.list()).sessions[0]!.id;
    const baseUrl = await hub.listen();
    const browser = await chromium.launch({ executablePath: CHROMIUM_EXEC });
    t.after(() => browser.close());

    for (const q of [
      { width: 1440, height: 900, theme: 'light' as const },
      { width: 1440, height: 900, theme: 'dark' as const },
      { width: 390, height: 844, theme: 'light' as const, touch: true },
      { width: 390, height: 844, theme: 'dark' as const, touch: true },
    ]) {
      liveText = '';
      let releaseQImg: (() => void) | undefined;
      const qImgReady = new Promise<void>((res) => {
        releaseQImg = res;
      });
      imgReadyRef = qImgReady;

      const { context, page, pageErrors } = await openPage(browser, q);
      await page.goto(
        `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(sid)}`,
      );
      const transcript = page.getByTestId('transcript');
      await transcript.locator('[data-message-id="a-29"]').waitFor();

      const msgU24 = transcript.locator('[data-message-id="u-24"]');
      const msgA25 = transcript.locator('[data-message-id="a-25"]');
      await msgU24.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await page.waitForTimeout(150);
      if (q.touch) {
        await triggerLongPress(page, msgA25);
        const sheet = page.getByTestId('message-action-sheet');
        await sheet.waitFor({ state: 'visible' });
        await sheet.getByTestId('message-sheet-select').click();
        await sheet.waitFor({ state: 'hidden' });
      } else {
        await msgA25.hover();
        await msgA25.getByTestId('message-action-select').click();
      }
      await msgU24.getByTestId('message-select-checkbox').click();
      assert.equal(await page.getByTestId('multi-select-count').innerText(), '已选 2 条');

      const anchorBefore = await transcript.evaluate((el) => {
        const edge = el.getBoundingClientRect().top;
        for (const n of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
          const r = n.getBoundingClientRect();
          if (r.height > 0 && r.bottom > edge)
            return { id: n.dataset.messageId!, offset: r.top - edge };
        }
        return null;
      });
      assert.ok(anchorBefore);

      const loadBtn = page.locator('.transcript-history-btn');
      await loadBtn.evaluate((el) => (el as HTMLButtonElement).click());
      liveText = `Streaming chunk 1 (${q.width}-${q.theme})...`;
      publish?.({ nativeId: session.nativeId, scope: 'messages' });
      await transcript.locator('[data-message-id="a-18"]').waitFor();

      await loadBtn.evaluate((el) => (el as HTMLButtonElement).click());
      liveText += '\n\nStreaming chunk 2 arriving at bottom.';
      publish?.({ nativeId: session.nativeId, scope: 'messages' });
      releaseQImg?.();
      await transcript.locator('[data-message-id="a-14"]').waitFor();
      await page.waitForTimeout(350);

      const after = await transcript.evaluate((el, id) => {
        const n = el.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
        return {
          offset: n ? n.getBoundingClientRect().top - el.getBoundingClientRect().top : null,
          nearEnd: el.scrollHeight - el.scrollTop - el.clientHeight < 32,
        };
      }, anchorBefore.id);
      assert.notEqual(after.offset, null);
      assert.ok(
        Math.abs(after.offset! - anchorBefore.offset) <= 4,
        `${q.width}-${q.theme}: Anchor drifted ${Math.abs(after.offset! - anchorBefore.offset).toFixed(2)}px`,
      );
      assert.equal(after.nearEnd, false);

      assert.deepEqual(
        await transcript
          .locator('[data-selected="true"]')
          .evaluateAll((els) => els.map((e) => e.getAttribute('data-message-id'))),
        ['u-24', 'a-25'],
      );
      await page.getByTestId('multi-select-quote').click();
      const quoted = await page.getByTestId('reply-input').inputValue();
      assert.ok(
        quoted.indexOf('Anchor prompt #24') >= 0 &&
          quoted.indexOf('Anchor reply #25') > quoted.indexOf('Anchor prompt #24'),
      );
      await assertNoOverflow(page, `e3-04-${q.width}-${q.theme}`);
      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  },
);

test(
  'E3-05: Rich content (safe HTML, Markdown, code copy, table, file link jump, long URL, image lightbox zoom/close/focus return) + untrusted XSS/navigation safety',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e3-05-'));
    const filesDir = join(root, 'proj');
    await mkdir(filesDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    const codeFile = join(filesDir, 'engine.ts');
    await writeFile(
      codeFile,
      [
        'export const v = 1;',
        'export function boot() {',
        '  const ready = true;',
        '  return ready ? "TARGET_LINE_4" : "NO";',
        '}',
      ].join('\n'),
    );
    const longUrl = `https://example.com/docs/${'segment-'.repeat(32)}end`;
    const richBody = [
      '<details><summary>展开安全详情</summary>包含 <kbd>Ctrl+K</kbd>、<mark>高亮文本</mark>、H<sub>2</sub>O 与 x<sup>2</sup>。</details>',
      '',
      '<script>window.__xssExecuted = "script"</script>',
      '<img src="x" onerror="window.__xssExecuted = \'img\'">',
      '<details onclick="window.__xssExecuted = \'onclick\'"><summary>恶意属性详情</summary>body</details>',
      '[BadJS](javascript:window.__xssExecuted="js") · [BadData](data:text/html,<script>window.__xssExecuted="data"</script>) · [ProtoRel](//evil.example/a)',
      '',
      '```ts\nconst answer = 42;\nconsole.log(answer);\n```',
      '',
      '| Component | Metric | Details |\n| --- | --- | --- |\n| MessageFlow | 180ms | Zero layout clipping across wide columns with long descriptions |',
      '',
      `查看源码：[engine.ts](${codeFile}:4:2)`,
      '',
      `超长链接：${longUrl}`,
    ].join('\n');

    const img1 = createPng(360, 220, [30, 80, 160]);
    const img2 = createPng(300, 200, [20, 130, 90]);
    const sess: NativeSession = {
      nativeId: 'rich-1',
      cwd: filesDir,
      title: 'Rich Content Safety',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [sess];
      },
      async lookup() {
        return sess;
      },
      async read() {
        return {
          session: sess,
          access: { mode: 'reply' },
          messages: [
            { id: 'r-u1', turnId: 'rt-1', role: 'user', text: 'Render rich content' },
            {
              id: 'r-img1',
              turnId: 'rt-1',
              role: 'assistant',
              text: '',
              presentation: {
                kind: 'attachment',
                mediaType: 'image/png',
                name: 'shot-one.png',
                imageKey: 'a'.repeat(64),
              },
            },
            {
              id: 'r-img2',
              turnId: 'rt-1',
              role: 'assistant',
              text: '',
              presentation: {
                kind: 'attachment',
                mediaType: 'image/png',
                name: 'shot-two.png',
                imageKey: 'b'.repeat(64),
              },
            },
            { id: 'r-a1', turnId: 'rt-1', role: 'assistant', text: richBody },
          ],
        };
      },
      async readImage(_id, key) {
        return key === 'a'.repeat(64) ? img1 : img2;
      },
      async send(nativeId) {
        return { nativeId };
      },
    };

    const hub = await createPierHub({
      stateDir: join(root, 'state'),
      plugins: [],
      bindings: [{ source: 'e3-05', adapter }],
      webRoot: WEB_ROOT,
    });
    t.after(() => hub.close());
    const sid = (await hub.service.list()).sessions[0]!.id;
    const baseUrl = await hub.listen();
    const browser = await chromium.launch({ executablePath: CHROMIUM_EXEC });
    t.after(() => browser.close());

    for (const q of [
      { width: 1440, height: 900, theme: 'light' as const },
      { width: 1440, height: 900, theme: 'dark' as const },
      { width: 390, height: 844, theme: 'light' as const, touch: true },
      { width: 390, height: 844, theme: 'dark' as const, touch: true },
    ]) {
      const { context, page, pageErrors } = await openPage(browser, q);
      await page.goto(
        `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(sid)}`,
      );
      const msg = page.locator('[data-message-id="r-a1"]');
      await msg.waitFor();

      const safeDetails = msg.locator('details', { hasText: '展开安全详情' });
      await safeDetails.locator('summary').click();
      assert.equal(await safeDetails.evaluate((el) => (el as HTMLDetailsElement).open), true);
      assert.equal(await safeDetails.locator('kbd').textContent(), 'Ctrl+K');
      assert.equal(await safeDetails.locator('mark').textContent(), '高亮文本');
      assert.equal(await safeDetails.locator('sub').textContent(), '2');
      assert.equal(await safeDetails.locator('sup').textContent(), '2');

      const sec = await msg.evaluate((el) => ({
        xss: (window as unknown as { __xssExecuted?: unknown }).__xssExecuted,
        scripts: el.querySelectorAll('script').length,
        handlers: el.querySelectorAll('[onclick],[onerror],[onmouseover]').length,
        badLinks: [...el.querySelectorAll('a')].filter((a) =>
          /^(javascript|data):/i.test(a.getAttribute('href') ?? ''),
        ).length,
      }));
      assert.deepEqual(sec, { xss: undefined, scripts: 0, handlers: 0, badLinks: 0 });
      const urlBefore = page.url();
      await msg.getByText('BadJS').click();
      assert.equal(page.url(), urlBefore);

      await msg.locator('.flow-code button', { hasText: '复制代码' }).click();
      await msg.locator('.flow-code small', { hasText: '已复制' }).waitFor();
      assert.equal(
        await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1)),
        'const answer = 42;\nconsole.log(answer);',
      );
      await msg.locator('.markdown-table-wrap table').waitFor();
      const longAnchor = msg.locator(`a[href="${longUrl}"]`);
      assert.equal(await longAnchor.getAttribute('target'), '_blank');
      assert.equal(await longAnchor.getAttribute('rel'), 'noopener noreferrer');
      await assertNoOverflow(page, `e3-05-${q.width}-${q.theme}`);

      await msg.getByTestId('file-link-chip').filter({ hasText: 'engine.ts' }).click();
      await page.locator('.pier-side-pane').getByText('TARGET_LINE_4').waitFor();
      await page.getByTestId('side-pane-close').click();
      await page.locator('.pier-side-pane').waitFor({ state: 'detached' });

      const thumb1 = page.getByRole('button', { name: '查看 shot-one.png' });
      await thumb1.locator('img').waitFor();
      await thumb1.focus();
      await thumb1.click();
      const dialog = page.getByRole('dialog', { name: '图片预览' });
      await dialog.locator('.turn-image-bar').getByText('1 / 2').waitFor();
      const fullImg = dialog.getByRole('img', { name: 'shot-one.png' });
      await fullImg.dblclick();
      await page.waitForFunction(
        () =>
          Number(document.querySelector('.turn-image-viewport')?.getAttribute('data-zoom') ?? '1') >
          1,
      );
      await fullImg.dblclick();
      await page.waitForFunction(
        () =>
          Number(
            document.querySelector('.turn-image-viewport')?.getAttribute('data-zoom') ?? '0',
          ) === 1,
      );
      await page.keyboard.press('ArrowRight');
      await dialog.locator('.turn-image-bar').getByText('2 / 2').waitFor();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.equal(
        await thumb1.evaluate((el) => document.activeElement === el),
        true,
        `${q.width}-${q.theme}: lightbox close must restore focus`,
      );

      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  },
);
