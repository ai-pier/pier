import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import { createStandbyPlugin } from '../plugins/standby/src/index.ts';
import { lab } from './helpers/v5-lab.ts';
import { quick, screen } from './helpers/v5-web.ts';

test('QA-6.1/2/7/8/9/10/11/20 Chromium', async (t) => {
  const l = await lab(t);
  const a = await l.seed('跨端核对'),
    b = await l.seed('复核会话');
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  t.after(() => browser.close());
  for (const full of [false, true]) {
    const h = await l.boot(
      full ? [createMattersPlugin(), createStandbyPlugin(), createCaptainPlugin()] : [],
    );
    const id = await h.ids();
    const A = id(a),
      B = id(b);
    for (const mobile of [false, true])
      for (const theme of ['light', 'dark'] as const) {
        await t.test(
          (full ? 'M3 + Captain' : 'M0') + ' ' + (mobile ? '390' : '1280') + ' ' + theme,
          async (sub) => {
            sub.after(async () => {
              for (const g of (await h.client.listSessionGroups()).groups)
                await h.client.detachSessionGroupMember(g.groupId, A);
            });
            const ui = await screen(browser, mobile, theme);
            const { page, press, check, snap } = ui;
            const by = (name: string) => page.getByTestId(name);
            await page.goto(h.url);
            await quick(page, mobile, full);
            if (full) await by('standby-recipe-footer').waitFor();
            await snap(full ? 'captain' : 'empty');
            if (!full) {
              await ui.finish();
              return;
            }
            await page.goto(h.url);
            await press(page.locator('[data-session-id="' + A + '"]').first());
            await by('thread-title').waitFor();
            const height = () =>
              page.locator('.thread-head').evaluate((el) => el.getBoundingClientRect().height);
            const before = await height();
            const pill = by('session-group-switcher');
            assert.equal(await pill.count(), 0);
            await press(by('session-more-menu'));
            await press(by('session-menu-add-group-member'));
            await press(by('sg-add-mode-link'));
            await press(by('sg-link-option-' + B));
            await by('sg-add-activate-checkbox').uncheck();
            await check(by('sg-add-submit'), 'add');
            await press(by('sg-add-submit'));
            await pill.waitFor();
            const after = await height();
            Object.assign(ui.measurements, { before, after });
            assert.equal(after - before, 0);
            assert.doesNotMatch(await pill.innerText(), /⚡|主力|替补|试跑/);
            await check(pill, 'switcher');
            await check(pill.locator('.sg-pill-count'), 'count');
            const view = by('session-group-view-' + B);
            const menu = by('session-group-menu-content');
            await press(pill);
            await menu.waitFor();
            assert.equal(await menu.locator('.sg-dot.is-active').count(), 1);
            assert.doesNotMatch(await menu.innerText(), /⚡|主力|替补|试跑/);
            if (mobile) {
              await menu.evaluate(async (el) => {
                for (let n: Element | null = el; n; n = n.parentElement)
                  await Promise.all(n.getAnimations().map((a) => a.finished));
              });
              const box = await menu.boundingBox();
              assert.ok(
                box && box.y > 0 && box.y + box.height <= 844 && box.y + box.height > 700,
                JSON.stringify(box),
              );
            }
            await snap('menu');
            await check(view, 'view');
            await check(by('session-group-detach-' + B), 'detach');
            await check(menu.locator('.sg-add-trigger'), 'add-more');
            await press(view);
            const back = by('session-group-back-to-active'),
              handoff = by('session-group-handoff-here');
            await by('session-group-readonly-bar').waitFor();
            assert.equal(await by('reply-input').count(), 0);
            await check(back, 'back');
            await check(handoff, 'handoff');
            await snap('readonly');
            const group = (await h.client.listSessionGroups()).groups[0]!;
            await press(back);
            await by('reply-input').waitFor();
            assert.equal((await h.client.getSessionGroup(group.groupId)).revision, group.revision);
            await press(pill);
            await press(view);
            await press(handoff);
            await by('reply-input').waitFor();
            assert.equal((await h.client.getSessionGroup(group.groupId)).activeSessionId, B);
            await ui.finish();
          },
        );
      }
  }
});
