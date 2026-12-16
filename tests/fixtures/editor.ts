import type { Locator, Page } from 'playwright';

/**
 * Read the visible text value of either a native `<textarea>`/`<input>` or a
 * CodeMirror 6 `contenteditable` editor (`role="textbox"`).
 */
export async function editorValue(locator: Locator): Promise<string> {
  return locator.evaluate((el) => {
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value;
    if (el.getAttribute('data-empty') === 'true') return '';
    const lines = Array.from(el.querySelectorAll('.cm-line'), (line) => line.textContent ?? '');
    return lines.length ? lines.join('\n') : (el.textContent ?? '');
  });
}

/**
 * Read the underlying raw text value of either a native `<textarea>`/`<input>`
 * or a CodeMirror 6 `contenteditable` editor (including folded Markdown syntax).
 */
export async function editorRawValue(locator: Locator): Promise<string> {
  return locator.evaluate((el) => {
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value;
    const getter = (el as unknown as Record<symbol, unknown>)[
      Symbol.for('pier.editor.getRawValue')
    ];
    if (typeof getter === 'function') return String((getter as () => string)());
    if (el.getAttribute('data-empty') === 'true') return '';
    const lines = Array.from(el.querySelectorAll('.cm-line'), (line) => line.textContent ?? '');
    return lines.length ? lines.join('\n') : (el.textContent ?? '');
  });
}

/**
 * Wait until the editor matching `selector` has the expected text value,
 * working seamlessly for both `<textarea>` and CodeMirror 6.
 */
export async function waitForEditorValue(page: Page, selector: string, expected: string) {
  await page.waitForFunction(
    ({ sel, target }) => {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el) return false;
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        return el.value === target;
      }
      if (el.getAttribute('data-empty') === 'true') return target === '';
      const lines = Array.from(el.querySelectorAll('.cm-line'), (line) => line.textContent ?? '');
      const value = lines.length ? lines.join('\n') : (el.textContent ?? '');
      return value === target;
    },
    { sel: selector, target: expected },
  );
}
