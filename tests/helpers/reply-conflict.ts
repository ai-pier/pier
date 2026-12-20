import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Page } from 'playwright';

export async function setLayout(page: Page, width: number, theme: 'light' | 'dark') {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate(async (value) => {
    document.documentElement.setAttribute('data-theme', value);
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  }, theme);
}

export async function captureLayouts(
  page: Page,
  dir: string,
  name: string,
  verify: () => Promise<void>,
) {
  for (const width of [360, 390, 1440]) {
    for (const theme of ['light', 'dark'] as const) {
      await setLayout(page, width, theme);
      await verify();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await page.screenshot({ path: join(dir, `${name}-${width}-${theme}.png`) });
    }
  }
  await setLayout(page, 390, 'light');
}

export async function assertConflictNotice(page: Page, language: 'zh' | 'en', next: boolean) {
  const notice = page.getByTestId('settings-conflict-recovery');
  const status = notice.getByRole('status');
  assert.equal(await status.getAttribute('aria-atomic'), 'true');
  assert.match(
    await status.innerText(),
    language === 'zh' ? /这条消息没有发送。草稿已保留。/ : /Message not sent\. Draft saved\./,
  );
  assert.equal(await page.locator('.composer .problem').count(), 0);
  assert.equal(await notice.locator('details[open]').count(), 0);
  const visible = await page.locator('.composer').innerText();
  assert.doesNotMatch(
    visible,
    /capability_insufficient|reply_settings_unavailable|ownership_conflict|session_in_use/,
  );
  assert.equal(visible.match(/下一轮|下轮|next turn/gi)?.length ?? 0, next ? 1 : 0, visible);
  assert.equal(
    await notice.evaluate((el) => {
      const actual = getComputedStyle(el);
      const sample = document.createElement('span');
      sample.style.backgroundColor = 'var(--bg-subtle)';
      el.appendChild(sample);
      const expected = getComputedStyle(sample).backgroundColor;
      sample.remove();
      return actual.backgroundColor === expected;
    }),
    true,
  );
  return visible;
}

// The thumbnail must be distinguishable from a blank or transparent image at phone size.
export async function colorChart(page: Page) {
  const uri = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 96;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    for (const [index, color] of ['#f15a40', '#ffcc33', '#2758ce', '#12b799'].entries()) {
      context.fillStyle = color;
      context.fillRect((index % 2) * 48, Math.floor(index / 2) * 48, 48, 48);
    }
    return canvas.toDataURL('image/png');
  });
  assert.match(uri, /^data:image\/png;base64,/);
  return Buffer.from(uri.split(',')[1], 'base64');
}

export async function assertVisibleDraft(page: Page, text: string, png: Buffer) {
  const input = page.getByTestId('reply-input');
  const photo = page.locator('.draft-photo img');
  const model = page.locator('.exec-model-name');
  const effort = page.locator('.exec-effort-tag');
  assert.equal(await input.inputValue(), text);
  assert.equal(await model.innerText(), 'gpt-x');
  assert.equal(await effort.innerText(), '高');
  await photo.waitFor();
  const decoded = await photo.evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight, url: image.currentSrc };
  });
  assert.deepEqual(decoded, {
    width: 96,
    height: 96,
    url: 'data:image/png;base64,' + png.toString('base64'),
  });
  for (const item of [input, photo, model, effort]) {
    assert.ok(await item.isVisible(), `${item} must be visible`);
    const box = await item.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(
      box &&
        viewport &&
        box.x >= 0 &&
        box.y >= 0 &&
        box.x + box.width <= viewport.width &&
        box.y + box.height <= viewport.height,
      `${item} is in the screenshot`,
    );
  }
}
