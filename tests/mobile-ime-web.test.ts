import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, devices, type CDPSession, type Locator, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeChange, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { editorRawValue } from './fixtures/editor.ts';
import {
  openSessionMenu,
  openMobileCompose,
  openMobileSessionList,
  waitForOverlayHistorySettled,
} from './helpers/mobile-nav.ts';

const phone = { width: 390, height: 844 };
const desktop = { width: 1440, height: 900 };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-ime-'));
  const session: NativeSession = {
    nativeId: '11111111-1111-4111-8111-111111111111',
    title: '输入法测试',
    activity: { state: 'idle' },
    cwd: dir,
    updatedAt: new Date().toISOString(),
  };
  const messages: Message[] = Array.from({ length: 64 }, (_, i) => ({
    id: 'm' + i,
    role: i % 2 ? 'assistant' : 'user',
    text: '历史消息 ' + i,
    at: session.updatedAt,
  }));
  const sent: string[] = [];
  let publish: ((change: NativeChange) => void) | undefined;
  function append(message: Message) {
    assert.ok(publish);
    messages.push(message);
    publish({ nativeId: session.nativeId, scope: 'messages' });
  }
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [session];
    },
    async lookup() {
      return session;
    },
    async read() {
      return { session, messages: [...messages], access: { mode: 'reply' } };
    },
    async observe(listener) {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
    async send(nativeId, text, _images, _settings, context) {
      sent.push(text);
      append({ id: 'sent' + sent.length, role: 'user', text, sourceMessageId: context?.requestId });
      return { nativeId };
    },
  };
  const service = new PierService([{ adapter, source: 'ime' }], () => true);
  const id = (await service.list()).sessions[0].id;
  const journal = new SendJournal(dir);
  const server = buildServer({ service, journal, webRoot: resolve('apps/web/dist') });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const home = base + '/#token=' + encodeURIComponent(journal.token);
  return { browser, home, thread: home + '&session=' + encodeURIComponent(id), append, sent, id };
}

// Keep the layout viewport intact. Resize and pan the browser's VisualViewport
// separately so missing either listener fails even when the editor stays focused.
async function keyboard(
  page: Page,
  pixels: number,
  top = 0,
  event: 'resize' | 'scroll' = 'resize',
) {
  await page.evaluate(
    async ({ pixels, top, event }) => {
      const viewport = window.visualViewport!;
      if (pixels) {
        Object.defineProperties(viewport, {
          height: { configurable: true, value: innerHeight - pixels },
          offsetTop: { configurable: true, value: top },
        });
      } else {
        Reflect.deleteProperty(viewport, 'height');
        Reflect.deleteProperty(viewport, 'offsetTop');
      }
      viewport.dispatchEvent(new Event(event));
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    },
    { pixels, top, event },
  );
}

async function assertLayout(page: Page, selector: string) {
  const result = await page.locator(selector).evaluate((element) => {
    const viewport = window.visualViewport!;
    const frame = document.querySelector('.app-frame')!.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    return {
      top: viewport.offsetTop,
      bottom: viewport.offsetTop + viewport.height,
      frameTop: frame.top,
      frameBottom: frame.bottom,
      boxTop: rect.top,
      boxBottom: rect.bottom,
      overflow: document.documentElement.scrollWidth - innerWidth,
      scrollY: window.scrollY,
    };
  });
  assert.equal(result.frameTop, result.top);
  assert.equal(result.frameBottom, result.bottom);
  assert.ok(
    result.boxBottom > result.boxTop &&
      result.boxTop >= result.top &&
      result.boxBottom <= result.bottom,
    JSON.stringify(result),
  );
  assert.equal(result.overflow, 0);
  assert.equal(result.scrollY, 0);
  return result;
}

async function assertMobileFont(input: Locator) {
  const size = await input.evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
  assert.ok(size >= 16, 'Unexpected mobile input font size ' + size);
}

async function assertFollowing(page: Page) {
  const geometry = await page.getByTestId('transcript').evaluate((list) => {
    const last = list.querySelectorAll('[data-message-id]');
    const rect = last[last.length - 1].getBoundingClientRect();
    const area = list.getBoundingClientRect();
    return {
      gap: list.scrollHeight - list.clientHeight - list.scrollTop,
      visible: rect.bottom <= area.bottom && rect.bottom > area.top,
    };
  });
  assert.ok(Math.abs(geometry.gap) <= 1 && geometry.visible, JSON.stringify(geometry));
}

for (const theme of ['light', 'dark'] as const) {
  test(
    'mobile visual viewport, history and dialogs in ' + theme,
    { timeout: 45_000 },
    async (t) => {
      const { browser, home, thread } = await fixture(t);
      const page = await browser.newPage({
        ...devices['Pixel 7'],
        viewport: phone,
        deviceScaleFactor: 1,
        locale: 'zh-CN',
      });
      page.setDefaultTimeout(8000);
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.addInitScript((theme) => localStorage.setItem('ai-pier.theme', theme), theme);
      await page.goto(thread);
      const reply = page.getByTestId('reply-input');
      await reply.waitFor();
      await page.locator('html[data-theme="' + theme + '"]').waitFor();
      assert.match(
        (await page.locator('meta[name="viewport"]').getAttribute('content')) ?? '',
        /interactive-widget=resizes-content/,
      );
      await assertMobileFont(reply);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } });
      const padding = () =>
        page.locator('.composer').evaluate((el) => getComputedStyle(el).paddingBottom);
      assert.equal(await padding(), '34px');
      const initial = await assertLayout(page, '.composer');
      assert.equal(initial.boxBottom, phone.height);
      await assertFollowing(page);

      await reply.tap();
      for (const height of [320, 360]) {
        await keyboard(page, height);
        const box = await assertLayout(page, '.composer');
        assert.equal(box.boxBottom, phone.height - height);
        assert.equal(await padding(), '16px');
        await assertFollowing(page);
      }
      await keyboard(page, 360, 80, 'scroll');
      await assertLayout(page, '.composer');
      await assertFollowing(page);
      await reply.blur();
      await assertLayout(page, '.composer');
      await reply.tap();
      await keyboard(page, 320, 80);
      await assertLayout(page, '.composer');
      await assertFollowing(page);
      await keyboard(page, 0);
      assert.deepEqual(await assertLayout(page, '.composer'), initial);
      assert.equal(await padding(), '34px');
      await assertFollowing(page);

      const list = page.getByTestId('transcript');
      await list.evaluate((el) => {
        el.scrollTop = el.scrollHeight / 2;
      });
      await page.locator('.jump-latest').waitFor();
      const readPosition = () => list.evaluate((el) => el.scrollTop);
      const historyTop = await readPosition();
      await reply.blur();
      await reply.tap();
      for (const height of [320, 360, 0]) {
        await keyboard(page, height);
        await assertLayout(page, '.composer');
        assert.equal(await readPosition(), historyTop);
      }
      await page.locator('.jump-latest').tap();
      await assertFollowing(page);

      // Chromium resizes-content can also shrink both viewports together.
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 0 } });
      await reply.tap();
      await page.setViewportSize({ width: phone.width, height: 524 });
      // ResizeObserver runs after animation frame callbacks, before paint.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      assert.equal((await assertLayout(page, '.composer')).boxBottom, 524);
      await assertFollowing(page);
      await page.setViewportSize(phone);
      await reply.blur();
      await openSessionMenu(page);
      await page.getByRole('button', { name: '分享会话' }).tap();
      const password = page.locator('#share-create-password');
      await password.tap();
      await keyboard(page, 360, 80);
      await assertMobileFont(password);
      await assertLayout(page, '.share-panel');
      await assertLayout(page, '#share-create-password');
      await keyboard(page, 0);
      await page.evaluate((supported) => {
        Object.defineProperty(navigator, 'share', {
          configurable: true,
          value: supported
            ? async (data: ShareData) => {
                document.body.dataset.share = JSON.stringify(data);
                throw new DOMException('Cancelled', 'AbortError');
              }
            : undefined,
        });
      }, theme === 'light');
      await password.fill('test-share-password');
      await page.getByRole('button', { name: '生成分享链接' }).tap();
      const created = page.getByTestId('share-created-card');
      await created.getByText('复制链接', { exact: true }).waitFor();
      if (theme === 'light') {
        await page.getByText('已取消系统分享，仍可复制链接。').waitFor();
        assert.equal(
          await page.locator('body').getAttribute('data-share'),
          JSON.stringify({ url: await created.getByTestId('share-created-url').innerText() }),
        );
      } else {
        assert.equal(await page.locator('body').getAttribute('data-share'), null);
      }
      await page.keyboard.press('Escape');
      await page.locator('.share-panel').waitFor({ state: 'detached' });
      await waitForOverlayHistorySettled(page);

      await page.goto(home);
      await openMobileCompose(page);
      const prompt = page.getByTestId('home-prompt');
      await page.getByTestId('home-env-summary').tap();
      const envPanel = page.getByTestId('home-env-panel');
      await envPanel.waitFor({ state: 'visible' });
      await assertMobileFont(envPanel.getByTestId('new-session-cwd-input'));
      await envPanel.getByRole('button', { name: '完成', exact: true }).tap();
      await envPanel.waitFor({ state: 'hidden' });
      await waitForOverlayHistorySettled(page);
      await prompt.tap();
      await assertMobileFont(prompt);
      const homeBox = await assertLayout(page, '.home-composer-box');
      await keyboard(page, 320);
      await assertLayout(page, '.home-composer-box');
      await keyboard(page, 320, 80, 'scroll');
      await assertLayout(page, '.home-composer-box');
      await prompt.blur();
      await prompt.tap();
      await keyboard(page, 360, 80);
      await assertLayout(page, '.home-composer-box');
      await keyboard(page, 0);
      assert.deepEqual(await assertLayout(page, '.home-composer-box'), homeBox);

      await openMobileSessionList(page);
      await page.getByTestId('session-menu-btn').tap();
      await page.getByTestId('session-menu-item-rename').tap();
      const rename = page.getByTestId('session-rename-input');
      await rename.tap();
      await assertMobileFont(rename);
      await keyboard(page, 360, 80);
      await assertLayout(page, '.pier-rename-dialog');
      await keyboard(page, 0);
      await page.keyboard.press('Escape');

      await page.evaluate(() => localStorage.setItem('ai-pier.editor-markdown', 'false'));
      await page.reload();
      await openMobileCompose(page);
      await assertMobileFont(page.locator('textarea#new-session-prompt'));
      await page.goto(thread);
      await page.locator('textarea#reply').tap();
      await assertMobileFont(reply);
      await keyboard(page, 360, 80);
      await assertLayout(page, '.composer');
      await page.close();

      const wide = await browser.newPage({ viewport: desktop });
      wide.on('pageerror', (error) => errors.push(error.message));
      await wide.addInitScript((theme) => localStorage.setItem('ai-pier.theme', theme), theme);
      await wide.goto(thread);
      await wide.getByTestId('reply-input').waitFor();
      const before = await assertLayout(wide, '.composer');
      assert.equal(before.boxBottom, desktop.height);
      await wide.getByTestId('reply-input').click();
      await keyboard(wide, 0);
      assert.deepEqual(await assertLayout(wide, '.composer'), before);
      assert.equal(
        await wide.locator('.app-frame').evaluate((el) => getComputedStyle(el).position),
        'static',
      );
      assert.deepEqual(errors, []);
    },
  );
}

// Let Chromium edit the focused surface. Dispatching composition events alone
// would bypass the EditContext text and selection used by Android Chrome.
async function compose(cdp: CDPSession, text: string) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Unidentified',
    windowsVirtualKeyCode: 229,
  });
  await cdp.send('Input.imeSetComposition', {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Unidentified',
    windowsVirtualKeyCode: 229,
  });
}

for (const editContext of [true, false]) {
  const mode = editContext ? 'EditContext' : 'contenteditable';
  test(
    'Android Chinese IME survives SSE and a second send via ' + mode,
    { timeout: 30_000 },
    async (t) => {
      const { browser, thread, append, sent, id } = await fixture(t);
      const page = await browser.newPage({
        ...devices['Pixel 7'],
        viewport: phone,
        locale: 'zh-CN',
      });
      page.setDefaultTimeout(8000);
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      if (!editContext)
        await page.addInitScript(() => {
          Reflect.deleteProperty(window, 'EditContext');
        });
      await page.goto(thread);
      const reply = page.getByTestId('reply-input');
      const cdp = await page.context().newCDPSession(page);
      await reply.tap();
      const attached = await reply.evaluate((el) => {
        const context = (el as HTMLElement & { editContext?: EventTarget }).editContext;
        const target = context ?? el;
        const events: string[] = [];
        for (const type of [
          'compositionstart',
          'compositionupdate',
          'textupdate',
          'compositionend',
        ]) {
          target.addEventListener(type, () => events.push(type));
        }
        el.addEventListener('keydown', (event) => {
          if (event instanceof KeyboardEvent && event.keyCode === 229) events.push(event.key);
        });
        Reflect.set(window, 'imeEvents', events);
        return Boolean(context);
      });
      assert.equal(attached, editContext);
      await keyboard(page, 320);
      await compose(cdp, 'n');
      await compose(cdp, 'ni');
      assert.equal(await editorRawValue(reply), 'ni');
      append({ id: 'sse', role: 'assistant', text: '组合时到达的新消息' });
      await page.getByTestId('transcript').getByText('组合时到达的新消息').waitFor();
      await keyboard(page, 360);
      await assertLayout(page, '.composer');
      await assertFollowing(page);
      assert.equal(
        await reply.evaluate(
          (el) =>
            el instanceof HTMLElement && el === document.activeElement && el.isContentEditable,
        ),
        true,
      );
      assert.equal(await editorRawValue(reply), 'ni');
      await compose(cdp, 'nihao');
      const allowed = await reply.evaluate((el) =>
        el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            keyCode: 229,
            isComposing: true,
            cancelable: true,
            bubbles: true,
          }),
        ),
      );
      assert.equal(allowed, true);
      assert.deepEqual(sent, []);
      await cdp.send('Input.insertText', { text: '你好' });
      const events: string[] = await page.evaluate(() => Reflect.get(window, 'imeEvents'));
      assert.ok(events.includes('Unidentified'));
      assert.deepEqual(
        events.filter((event) => event.startsWith('composition') && event !== 'compositionupdate'),
        ['compositionstart', 'compositionend'],
      );
      assert.ok(events.includes(editContext ? 'textupdate' : 'compositionupdate'));
      assert.equal(await editorRawValue(reply), '你好');
      await page.waitForFunction(
        (draftId) => {
          const raw = localStorage.getItem('ai-pier.draft.' + draftId);
          if (!raw) return false;
          try {
            return JSON.parse(raw).text === '你好';
          } catch {
            return false;
          }
        },
        id,
        { timeout: 2_000 },
      );
      await page.getByTestId('send').tap();
      // awaitingDelivery clears the editor while temporarily locking it (which detaches EditContext);
      // wait until delivery settles and the editor unlocks before inspecting EditContext.
      await page.locator('#reply[data-empty=true]:not([aria-disabled=true])').waitFor();
      assert.deepEqual(sent, ['你好']);
      if (editContext) {
        const state = await reply.evaluate((el) => {
          const { text, selectionStart, selectionEnd } = (
            el as HTMLElement & {
              editContext: { text: string; selectionStart: number; selectionEnd: number };
            }
          ).editContext;
          return { text, selectionStart, selectionEnd };
        });
        assert.deepEqual(state, { text: '', selectionStart: 0, selectionEnd: 0 });
      }
      await keyboard(page, 0);
      await reply.tap();
      await page.keyboard.press('Control+z');
      assert.equal(await editorRawValue(reply), '', 'undo cannot recover a sent message');
      await keyboard(page, 320);
      await compose(cdp, 'shi');
      await compose(cdp, 'shijie');
      await cdp.send('Input.insertText', { text: '世界' });
      assert.equal(await editorRawValue(reply), '世界');
      await cdp.send('Input.insertText', { text: ' **测试** ' });
      await compose(cdp, 'wan');
      await compose(cdp, 'wancheng');
      await cdp.send('Input.insertText', { text: '完成' });
      assert.equal(await editorRawValue(reply), '世界 **测试** 完成');
      await reply.blur();
      await reply.locator('.cm-md-strong', { hasText: '测试' }).waitFor();
      await page.getByTestId('send').tap();
      await page.locator('#reply[data-empty=true]').waitFor();
      assert.deepEqual(sent, ['你好', '世界 **测试** 完成']);
      assert.deepEqual(errors, []);
    },
  );
}

test('a tall draft leaves the caret and latest message visible on a short phone', async (t) => {
  const { browser, thread } = await fixture(t);
  const page = await browser.newPage({
    ...devices['Pixel 7'],
    viewport: { width: 360, height: 640 },
    deviceScaleFactor: 1,
  });
  await page.goto(thread);
  const reply = page.getByTestId('reply-input');
  await reply.tap();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.insertText', { text: '长草稿\n'.repeat(20) + '末行' });
  const scroller = page.locator('.composer .cm-scroller');
  await reply.getByText('末行').waitFor();
  for (const pixels of [0, 280, 320, 0]) {
    await keyboard(page, pixels);
    await assertLayout(page, '.composer');
    await assertFollowing(page);
    const gap = await scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    assert.ok(Math.abs(gap) <= 1, 'Last line clipped by ' + gap + 'px');
  }
});
