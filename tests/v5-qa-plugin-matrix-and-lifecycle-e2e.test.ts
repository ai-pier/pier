import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { addPluginEntries, loadPluginHost, removePluginEntry } from '../apps/daemon/src/plugins.ts';
import { inputs, lab, until, type Lab } from './helpers/v5-lab.ts';
import { quick, screen } from './helpers/v5-web.ts';
import { duty } from './helpers/v5-duty.ts';

const entry = (name: string) => resolve('plugins', name, 'src/index.ts');
async function installed(l: Lab) {
  const host = await loadPluginHost(l.stateDir, { HOME: l.homeDir });
  assert.deepEqual(host.pluginFailures, []);
  return host;
}

async function extension(l: Lab) {
  const file = join(l.root, 'channel.mjs');
  const web = join(l.root, 'channel-web.js');
  await writeFile(
    file,
    `
 export default {id:'channel',name:'试验通道',protocolVersion:1,web:{entryFile:${JSON.stringify(web)}},
 server(host){
 const model='work-backup';
 const profile={agent:'codex',provider:'work-b',model};
 host.registerProviderExtension({providers:[{id:'work-b',label:'试验通道',trustDomain:'internal',wireApi:'openai-responses',baseUrl:${JSON.stringify(l.modelUrl)},models:[model],defaultModel:model,
 listModels:async()=>[{id:model,name:model,acceptsImages:false}],resolveCredentials:()=>({apiKey:'local-only'})}],
 quickConfig:{label:{zh:'试验通道',en:'Channel'},recommendedRecipes:[{id:'local',name:{zh:'建议方案',en:'Suggested'},lead:profile,worker:profile}]}});
 }};`,
  );
  await writeFile(
    web,
    `
 export function register(host){
   let off;
   let live=0,events=0;
   const control=(e)=>{
     off?.();
     off=undefined;
     if(e.detail!=='off') off=host.registerSlot('collaboration-recipe.footer',(node)=>{
       live++;
       const probe=()=>events++;
       window.addEventListener('qa-probe',probe);
       node.dataset.testid='qa-footer';
       node.textContent=e.detail;
       return ()=>{live--;window.removeEventListener('qa-probe',probe)};
     });
   };
   const report=()=>{
      document.body.dataset.listeners=String(live);
      document.body.dataset.events=String(events);
   };
   window.addEventListener('qa-change',control);
   window.addEventListener('qa-report',report);
   return ()=>{off?.();window.removeEventListener('qa-change',control);window.removeEventListener('qa-report',report)};
 }`,
  );
  return file;
}

test('QA-3.1–5/7/13/14 M0–M4 real plugin manifests, navigation, route and slot lifetime', async (t) => {
  const l = await lab(t);
  await l.seed('插件组合核对');
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const channel = await extension(l);
  const env = { HOME: l.homeDir };
  const matrix = [
    [],
    ['matters'],
    ['matters', 'channel'],
    ['matters', 'standby'],
    ['matters', 'standby', 'captain', 'channel'],
  ];
  for (const [index, ids] of matrix.entries()) {
    await l.stop();
    const previous = (await installed(l)).plugins.map((p) => p.id);
    for (const id of previous) if (!ids.includes(id)) await removePluginEntry(l.stateDir, id, env);
    for (const id of ids)
      if (!previous.includes(id))
        await addPluginEntries(l.stateDir, [id === 'channel' ? channel : entry(id)], { env });
    const { plugins } = await installed(l);
    assert.deepEqual(plugins.map((p) => p.id).sort(), ids.slice().sort());
    const h = await l.boot(plugins);
    const has = (id: string) => ids.includes(id);
    for (const [id, path] of [
      ['matters', '/api/matters'],
      ['standby', '/api/plugins/standby/policy'],
      ['captain', '/api/plugins/captain/captains'],
    ] as const) {
      const response = await fetch(h.baseUrl + path, {
        headers: { authorization: 'Bearer ' + h.token },
      });
      assert.equal(response.status, has(id) ? 200 : 404, path);
      await response.body?.cancel();
    }
    const rec = await h.client.requestJson<{ extensions: unknown[] }>(
      '/api/providers/recommendations',
    );
    assert.equal(rec.extensions.length, Number(has('channel')));
    const catalog = await h.client.requestJson<{ providerExtensions?: unknown[] }>(
      '/api/create/catalog',
    );
    assert.deepEqual(catalog.providerExtensions, has('channel') ? rec.extensions : undefined);
    const cases =
      index === 4
        ? ([
            [false, 'dark'],
            [false, 'light'],
            [true, 'light'],
            [true, 'dark'],
          ] as const)
        : ([[true, 'dark']] as const);
    for (const [mobile, theme] of cases) {
      const ui = await screen(browser, mobile, theme);
      const { page } = ui;
      await page.goto(h.url);
      await quick(page, mobile, has('captain'));
      const visible = async (name: string, expected: boolean) => {
        const node = page.getByTestId(name);
        if (expected) await node.waitFor();
        assert.equal(await node.count(), Number(expected), name);
      };
      await visible('collaboration-recipes-section', has('matters'));
      await visible('cr-provider-group-channel', has('channel'));
      await visible('standby-recipe-footer', has('standby'));
      await ui.snap('matrix-' + index);
      if (index === 2) {
        for (const [i, value] of ['first', 'second', 'off'].entries()) {
          await page.evaluate(
            (v) => window.dispatchEvent(new CustomEvent('qa-change', { detail: v })),
            value,
          );
          await visible('qa-footer', value !== 'off');
          if (i < 2) assert.equal(await page.getByTestId('qa-footer').innerText(), value);
          const counts = await page.evaluate(() => {
            window.dispatchEvent(new Event('qa-probe'));
            window.dispatchEvent(new Event('qa-report'));
            return [document.body.dataset.listeners, document.body.dataset.events];
          });
          assert.deepEqual(counts, [i < 2 ? '1' : '0', String(Math.min(2, i + 1))]);
        }
      }
      await ui.finish();
    }
    t.diagnostic('M' + index + ' ' + ids.join(','));
  }
});

for (const manual of [true, false])
  test('QA-3.9/11/12 disable, remove and reinstall while on duty, manual=' + manual, async (t) => {
    const l = await lab(t);
    const env = { HOME: l.homeDir };
    await addPluginEntries(l.stateDir, [entry('matters'), entry('standby')], { env });
    const d = await duty(l, false, (await installed(l)).plugins);
    const gate = l.hold();
    const child = await d.dispatch(d.h, d.A, d.primaryWorker, gate.marker);
    await until(() => l.requests.some((p) => p.includes(gate.marker)), 'worker accepted');
    d.exhaust('lead');
    await d.scope('lead_only');
    d.recover('lead', 20);
    await until(() => d.timers.size === 1, 'active recovery timer before shutdown');
    const { id } = (await d.h.standby.getStatus()).activeDuties[0]!;
    const disabled = await (
      await installed(l)
    ).pluginManagement({ action: manual ? 'disable' : 'remove', id: 'standby' });
    assert.equal(disabled.restartRequired, true);
    await l.stop();
    assert.equal(d.timers.size, 0);
    const without = await l.boot((await installed(l)).plugins);
    await assert.rejects(without.standby.getStatus(), { status: 404 });
    assert.equal((await without.client.getSessionGroup(d.group)).activeSessionId, d.B);
    gate.release();
    await until(
      async () => (await inputs(l, d.b)).some((m) => m.includes(child)),
      'worker callback after disable',
    );
    assert.equal((await inputs(l, d.a)).filter((m) => m.includes(child)).length, 0);
    assert.equal((await inputs(l, d.b)).filter((m) => m.includes(child)).length, 1);
    const browser = await chromium.launch({ args: ['--no-sandbox'] });
    try {
      const ui = await screen(browser, true, 'light');
      await ui.page.goto(without.url);
      await quick(ui.page, true, false);
      await ui.page.getByTestId('collaboration-recipes-section').waitFor();
      assert.equal(await ui.page.getByTestId('standby-recipe-footer').count(), 0);
      await ui.finish();
    } finally {
      await browser.close();
    }
    if (manual)
      await without.client.switchSessionGroup(d.group, {
        toSessionId: d.A,
        expectedActiveSessionId: d.B,
      });
    if (manual) await removePluginEntry(l.stateDir, 'standby', env);
    await l.stop();
    await addPluginEntries(l.stateDir, [entry('standby')], { env });
    const restored = await l.boot(d.observed((await installed(l)).plugins), d.clock);
    const st = await restored.standby.getStatus();
    assert.deepEqual(
      st.activeDuties.map((row) => row.id),
      manual ? [] : [id],
    );
    assert.equal(
      (await restored.client.getSessionGroup(d.group)).activeSessionId,
      manual ? d.A : d.B,
    );
    assert.equal(d.timers.size, manual ? 0 : 1);
    if (!manual) {
      await restored.client.switchSessionGroup(d.group, {
        toSessionId: d.A,
        expectedActiveSessionId: d.B,
      });
      assert.deepEqual((await restored.standby.getStatus()).activeDuties, []);
      assert.equal(d.timers.size, 0);
    }
  });

test('QA-3.10 unload a worker channel while on duty without rewriting defaults or sending', async (t) => {
  const l = await lab(t);
  const channel = await extension(l);
  const env = { HOME: l.homeDir };
  await addPluginEntries(l.stateDir, [entry('matters'), entry('standby'), channel], { env });
  const d = await duty(l, false, (await installed(l)).plugins);
  const defaults = () => d.h.client.requestJson('/api/providers/defaults');
  await d.h.client.requestJson('/api/providers/defaults/openai-responses', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: 'lead-a' }),
  });
  const initial = await defaults();
  assert.match(JSON.stringify(initial), /lead-a/);
  d.exhaust('work');
  await d.scope('worker_only');
  await d.dispatch(d.h, d.A, d.standbyWorker);
  d.exhaust('lead');
  await d.scope('both');
  await removePluginEntry(l.stateDir, 'channel', env);
  await l.stop();
  const h = await l.boot((await installed(l)).plugins);
  assert.deepEqual(await h.client.requestJson('/api/providers/defaults'), initial);
  assert.deepEqual(await h.client.requestJson('/api/providers/recommendations'), {
    extensions: [],
  });
  const count = l.requests.length;
  await assert.rejects(d.dispatch(h, d.B, d.standbyWorker), {
    code: 'explicit_channel_unavailable',
  });
  assert.equal(l.requests.length, count);
  await h.client.switchSessionGroup(d.group, { toSessionId: d.A, expectedActiveSessionId: d.B });
  assert.equal(
    (await h.client.send('group:' + d.group, '原会话核对', crypto.randomUUID())).nativeId,
    d.a,
  );
  assert.deepEqual(await h.client.requestJson('/api/providers/defaults'), initial);
});
