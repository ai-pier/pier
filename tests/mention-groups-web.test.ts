import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Locator } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { createMattersNextPlugin } from '../plugins/matters-next/src/index.ts';
import { editorRawValue } from './fixtures/editor.ts';

type Setup = 'none' | 'matters' | 'matters-next';
const deck = '驾驶舱 · ' + 'Workspace overview '.repeat(4).trim();
const secondary = 'AI Pier';
const titles = [
  'Source',
  'Captain',
  'Reviewer',
  'Designer',
  'Architect',
  ...Array.from({ length: 12 }, (_, i) => 'Worker ' + i),
  'Solo',
];
const matrix = [
  { width: 1280, theme: 'light', lang: 'zh' },
  { width: 1280, theme: 'dark', lang: 'en' },
  { width: 390, theme: 'light', lang: 'en' },
  { width: 390, theme: 'dark', lang: 'zh' },
] as const;

async function fixture(t: TestContext, setup: Setup) {
  const state = await mkdtemp(join(tmpdir(), 'pier-picker-'));
  const entries = titles.map(
    (title, i): NativeSession => ({
      nativeId: 'session-' + i,
      title,
      cwd: join(state, 'very-long-project-directory-'.repeat(4)),
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      activity: { state: 'idle' },
    }),
  );
  const lookup = async (id: string) => {
    const found = entries.find((s) => s.nativeId === id);
    assert.ok(found);
    return found;
  };
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return entries;
    },
    lookup,
    async read(id) {
      return {
        session: await lookup(id),
        messages: [{ id: 'first', role: 'user', text: 'Inspect' }],
        access: { mode: 'reply' },
      };
    },
    async send() {
      assert.fail('Mention selection must never send a message');
    },
  };
  const service = new PierService([{ adapter, source: 'picker' }], () => true);
  const journal = new SendJournal(state);
  const plugins =
    setup === 'none'
      ? []
      : setup === 'matters'
        ? [createMattersPlugin()]
        : [createMattersNextPlugin({ worktreeBase: join(state, 'worktrees') })];
  const server = buildServer({ service, journal, plugins, webRoot: resolve('apps/web/dist') });
  t.after(async () => {
    await server.close();
    await rm(state, { recursive: true, force: true });
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl: base, token: journal.token });
  const { sessions } = await client.list();
  const ids = entries.map((rec) => {
    const session = sessions.find((s) => s.nativeId === rec.nativeId);
    assert.ok(session);
    return session.id;
  });
  if (setup !== 'none') {
    const legacy = new MattersClient(client);
    const post = <T>(path: string, data: object) =>
      client.requestJson<T>('/api/matters-next/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
    for (const [title, start, end, lead] of [
      [deck, 0, 4, 1],
      [secondary, 4, 17, 4],
    ] as const) {
      const { id: matterId } =
        setup === 'matters'
          ? await legacy.createMatter({ title })
          : (await post<{ matter: { id: string } }>('matters', { title })).matter;
      for (let i = start; i < end; i++) {
        const role = i === lead ? 'coordinator' : 'member';
        if (setup === 'matters')
          await legacy.assignSessionMatter(matterId, {
            sessionId: ids[i],
            role,
            contextMode: 'organize',
          });
        else
          await post('sessions/' + encodeURIComponent(ids[i]) + '/assign', {
            matterId,
            role,
            contextMode: 'organize',
          });
      }
    }
  }
  return { base, ids, token: journal.token };
}

async function assertLayout(popover: Locator) {
  const layout = await popover.evaluate((el) => {
    const list = el.querySelector<HTMLElement>('.mention-popover-list')!;
    const rect = el.getBoundingClientRect();
    return {
      scrolls: list.scrollHeight > list.clientHeight,
      fits:
        rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
      overflow: Math.max(
        ...[document.documentElement, el, list, ...list.children].map(
          (e) => e.scrollWidth - e.clientWidth,
        ),
      ),
    };
  });
  assert.deepEqual(layout, { scrolls: true, fits: true, overflow: 0 });
}

async function verifyActive(popover: Locator, id: string) {
  const option = popover.locator('.mention-option.is-highlighted');
  assert.equal(await option.getAttribute('data-session-id'), id);
  assert.ok(
    await option.evaluate((el) => {
      const row = el.getBoundingClientRect();
      const list = el.closest('.mention-popover-list')!.getBoundingClientRect();
      return row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
    }),
    'highlighted session is fully visible',
  );
}

for (const setup of ['none', 'matters', 'matters-next'] as const) {
  test(
    'Playwright mention picker on desktop and touch, both themes: ' + setup,
    { timeout: 90_000 },
    async (t) => {
      const { base, token, ids } = await fixture(t, setup);
      const browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      t.after(() => browser.close());
      for (const { width, theme, lang } of matrix) {
        t.diagnostic([setup, width, theme, lang].join(' '));
        const mobile = width === 390;
        const page = await browser.newPage({
          viewport: { width, height: 844 },
          hasTouch: mobile,
          isMobile: mobile,
        });
        page.setDefaultTimeout(6000);
        const errors: string[] = [];
        page.on('pageerror', (err) => errors.push(err.message));
        await page.addInitScript(
          ({ theme, plain }) => {
            localStorage.setItem('ai-pier.theme', theme);
            localStorage.setItem('ai-pier.editor-markdown', String(!plain));
          },
          { theme, plain: lang === 'en' },
        );
        await page.goto(
          base +
            '/?lang=' +
            lang +
            '#token=' +
            encodeURIComponent(token) +
            '&session=' +
            encodeURIComponent(ids[0]),
        );
        const input = page.getByTestId('reply-input');
        await input.click();
        await input.pressSequentially('@');
        const popover = page.getByTestId('mention-popover');
        const options = popover.getByTestId('mention-option');
        const headings = popover.getByTestId('mention-group');
        await options.first().waitFor();
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
        const click = async (el: Locator) => (mobile ? el.tap() : el.click());
        if (setup === 'none') {
          assert.equal(await headings.count(), 0);
          assert.equal(await options.count(), 12);
          await assertLayout(popover);
          await input.press('ArrowUp');
          await verifyActive(popover, ids[6]);
          await input.press('ArrowDown');
          await verifyActive(popover, ids[17]);
          await input.pressSequentially('Solo ');
          await popover.waitFor({ state: 'hidden' });
          await input.press('Backspace');
          await click(options.first());
          assert.equal(await editorRawValue(input), '@Solo ');
        } else {
          await headings.nth(2).waitFor();
          assert.deepEqual(await popover.locator('.mention-group-label').allTextContents(), [
            deck,
            secondary,
            lang === 'zh' ? '独立会话' : 'Standalone',
          ]);
          assert.deepEqual(await popover.locator('.mention-group-count').allTextContents(), [
            '3',
            '13',
            '1',
          ]);
          assert.equal(
            await headings.first().locator('.mention-group-badge').innerText(),
            lang === 'zh' ? '当前事项' : 'Current',
          );
          assert.equal(
            await options.first().locator('.mention-plugin-badge').innerText(),
            lang === 'zh' ? '主控' : 'Lead',
          );
          assert.deepEqual(
            await options.evaluateAll((els) => els.map((el) => el.getAttribute('data-session-id'))),
            [ids[1], ids[3], ids[2], ids[4], ...ids.slice(5, 17).reverse(), ids[17]],
          );
          await assertLayout(popover);
          await click(headings.nth(1));
          assert.equal(await headings.nth(1).getAttribute('aria-expanded'), 'false');
          assert.equal(await options.count(), 4);
          await input.press('ArrowUp');
          await verifyActive(popover, ids[17]);
          await input.press('ArrowUp');
          await verifyActive(popover, ids[2]);
          await input.press('ArrowDown');
          await verifyActive(popover, ids[17]);
          await click(headings.nth(1));
          assert.equal(await options.count(), 17);
          await verifyActive(popover, ids[4]);
          await input.press('ArrowUp');
          await verifyActive(popover, ids[2]);
          await input.press('ArrowDown');
          await verifyActive(popover, ids[4]);
          await input.press('ArrowUp');
          await input.press('ArrowUp');
          await input.press('ArrowUp');
          await verifyActive(popover, ids[1]);
          await input.press('ArrowUp');
          await verifyActive(popover, ids[17]);
          await input.press('ArrowDown');
          await verifyActive(popover, ids[1]);
          await click(headings.nth(1));
          await click(headings.first());
          await verifyActive(popover, ids[17]);
          await click(headings.last());
          assert.equal(await options.count(), 0);
          await input.press('ArrowDown');
          await input.press('Enter');
          await input.press('Tab');
          assert.equal(await editorRawValue(input), '@');
          assert.equal(await headings.count(), 3);
          await page.keyboard.type('AI Pier');
          assert.equal(await headings.count(), 1);
          assert.equal(await headings.first().getAttribute('aria-expanded'), 'true');
          assert.equal(await options.count(), 13);
          await verifyActive(popover, ids[4]);
          await input.press('ArrowDown');
          await verifyActive(popover, ids[16]);
          await input.press('Tab');
          await popover.waitFor({ state: 'hidden' });
          assert.equal(await editorRawValue(input), '@Worker 11 ');
          await page.keyboard.insertText('@驾驶舱');
          await options.first().waitFor();
          assert.equal(await options.count(), 3);
          await page.keyboard.insertText(deck.slice('驾驶舱'.length));
          assert.equal(await options.count(), 3);
          await input.press('ArrowDown');
          await input.press('Enter');
          assert.equal(await editorRawValue(input), '@Worker 11 @Designer ');
          await page.getByTestId('compose-mention-btn').click();
          const search = popover.locator('input');
          await click(headings.first());
          await search.fill('Reviewer');
          assert.equal(await headings.first().getAttribute('aria-expanded'), 'true');
          assert.equal(await popover.locator('.mention-group-count').innerText(), '1');
          await search.fill('');
          assert.equal(await headings.first().getAttribute('aria-expanded'), 'false');
          await search.fill('Solo');
          assert.equal(await headings.count(), 0);
          assert.equal(await options.count(), 1);
          await search.fill('AI Pier');
          await click(options.last());
          assert.equal(await editorRawValue(input), '@Worker 11 @Designer @Worker 0 ');
          assert.equal(await page.getByTestId('draft-mention-chip').count(), 3);
          await page.getByTestId('compose-mention-btn').click();
          await click(headings.first());
          await search.press('ArrowUp');
          await verifyActive(popover, ids[17]);
          await search.press('Tab');
          assert.equal(await editorRawValue(input), '@Worker 11 @Designer @Worker 0 @Solo ');
          if (width === 1280 && theme === 'light') {
            await page.goto(base + '/?lang=zh');
            const prompt = page.getByTestId('home-prompt');
            await prompt.click();
            await prompt.pressSequentially('@');
            await headings.nth(2).waitFor();
            assert.equal(await popover.locator('.mention-group-badge').count(), 0);
            await click(headings.first());
            await page.keyboard.type('AI Pier');
            await options.nth(12).waitFor();
            await prompt.press('Enter');
            assert.equal(await editorRawValue(prompt), '@Architect ');
          }
        }
        assert.deepEqual(errors, []);
        await page.close();
      }
    },
  );
}
