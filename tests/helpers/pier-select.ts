import type { Locator, Page } from 'playwright';

/** Read the current selected value from a PierSelect combobox trigger. */
export async function readPierSelectValue(trigger: Locator): Promise<string> {
  return (await trigger.getAttribute('data-value')) ?? '';
}

async function openPierSelectListbox(page: Page, trigger: Locator): Promise<Locator> {
  await trigger.waitFor({ state: 'visible' });
  const handle = await trigger.elementHandle();
  if (!handle) throw new Error('PierSelect trigger element not found');
  try {
    await handle.click();
    const controls = await handle.getAttribute('aria-controls');
    const listbox = controls
      ? page.locator(`[role="listbox"][id=${JSON.stringify(controls)}]`)
      : page.locator('[data-pier-select-root] [role="listbox"]').last();
    await listbox.waitFor({ state: 'visible' });
    return listbox;
  } finally {
    await handle.dispose();
  }
}

/** Open a PierSelect combobox (desktop popover or mobile bottom sheet) and pick an option by value. */
export async function pickPierSelectOption(
  page: Page,
  trigger: Locator,
  value: string,
): Promise<void> {
  const listbox = await openPierSelectListbox(page, trigger);
  const option = listbox.locator(`[role="option"][data-value=${JSON.stringify(value)}]`);
  await option.click();
}

/** Open a PierSelect combobox, collect its visible option entries, and dismiss with Escape. */
export async function listPierSelectOptions(
  page: Page,
  trigger: Locator,
): Promise<Array<{ value: string; label: string; disabled: boolean }>> {
  const listbox = await openPierSelectListbox(page, trigger);
  const items = await listbox.locator('[role="option"]').evaluateAll((els) =>
    els.map((el) => ({
      value: el.getAttribute('data-value') ?? '',
      label: (el.textContent ?? '').trim(),
      disabled: el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true',
    })),
  );
  await page.keyboard.press('Escape');
  await listbox.waitFor({ state: 'detached' });
  return items;
}
