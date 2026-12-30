import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
async function readQuotaCss(): Promise<string> {
  const [selectCss, base, redesign, windowGrid, matrix, webStyle] = await Promise.all([
    readFile(resolve(root, 'packages/react/src/primitives/pier-select.css'), 'utf8'),
    readFile(resolve(root, 'plugins/usage/src/ui/quota.css'), 'utf8'),
    readFile(resolve(root, 'plugins/usage/src/ui/quota-card.css'), 'utf8'),
    readFile(resolve(root, 'plugins/usage/src/ui/quota-window-grid.css'), 'utf8'),
    readFile(resolve(root, 'plugins/usage/src/ui/quota-matrix.css'), 'utf8'),
    readFile(resolve(root, 'plugins/usage/src/web/style.css'), 'utf8'),
  ]);
  return `${selectCss.replace(/^@import[^\n]*\n/gm, '')}\n${base}\n${redesign}\n${windowGrid}\n${matrix}\n${webStyle.replace(/^@import[^\n]*\n/gm, '')}`;
}
const browserSource = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { createApp, h } from 'vue';
import { PierQuotaOverview } from './plugins/usage/src/ui/PierQuotaOverview.tsx';
import { PierQuotaCard } from './plugins/usage/src/ui/PierQuotaCard.tsx';
import { PierSessionQuotaBadge } from './plugins/usage/src/ui/PierSessionQuotaBadge.tsx';
import { PierSessionQuotaBadge as VueBadge } from './plugins/usage/src/vue/quota.ts';
import { register } from './plugins/usage/src/web/entry.tsx';
import { quotaTargetKey } from './plugins/usage/src/quota-model.ts';
const now=Date.now(), observedAt=new Date(now).toISOString();
const target={deviceId:'device-a',sourceBindingId:'runtime.aaaaaaaaaaaaaaaaaaaaaaaa',owner:{kind:'runtime',agent:'test-runtime'},quotaScopeId:'profile-a',accountGeneration:'generation-a'};
const snapshot={version:1,target,label:'Profile A',observedAt,completeness:'complete',windows:[
{id:'short',label:'5h窗',metric:{kind:'percent',usedPercent:20,remainingPercent:80},modelMatch:{kind:'all'},source:'active',observedAt,windowSeconds:18000,resetsAt:new Date(now+3600000).toISOString()},
{id:'long',label:'7d窗',metric:{kind:'percent',usedPercent:25,remainingPercent:75},modelMatch:{kind:'all'},source:'active',observedAt,windowSeconds:604800,resetsAt:new Date(now+86400000).toISOString()}]};
const view={target,current:{kind:'available',snapshot},freshness:'fresh',connectivity:'online',nextRefreshAt:new Date(now+60000).toISOString()};
const native={version:1,attribution:{sessionId:'native',deviceId:target.deviceId,sourceBindingId:target.sourceBindingId,agent:'test-runtime',channel:'native',nativeMode:'subscription',quotaTarget:target,observedAt,model:{id:'model-a',basis:'selected',observedAt}},quotaVisibility:'visible',view,canRefresh:true};
const proxy={version:1,attribution:{sessionId:'proxy',deviceId:target.deviceId,sourceBindingId:target.sourceBindingId,agent:'test-runtime',channel:'provider',providerId:'custom-gateway',providerLabel:'Custom gateway',observedAt},quotaVisibility:'unavailable',canRefresh:false};
const missingProvenance={version:1,attribution:{sessionId:'missing-provenance',deviceId:target.deviceId,sourceBindingId:target.sourceBindingId,agent:'test-runtime',channel:'unknown',reason:'missing-provenance',observedAt},quotaVisibility:'unavailable',canRefresh:false};
const conflict={version:1,attribution:{sessionId:'conflict',deviceId:target.deviceId,sourceBindingId:target.sourceBindingId,agent:'test-runtime',channel:'unknown',reason:'conflict',observedAt},quotaVisibility:'unavailable',canRefresh:false};
const sourceUnavailable={version:1,attribution:{sessionId:'source-unavailable',deviceId:target.deviceId,sourceBindingId:target.sourceBindingId,agent:'test-runtime',channel:'unknown',reason:'source-unavailable',observedAt},quotaVisibility:'unavailable',canRefresh:false};
const stalePartialSnapshot={version:1,target,label:'Profile A',observedAt:new Date(now-600000).toISOString(),completeness:'partial',windows:[
{id:'group-only',label:'Gemini Models · Weekly Limit Remaining',metric:{kind:'percent',usedPercent:38,remainingPercent:62},modelMatch:{kind:'group',groupId:'Gemini Models'},source:'active',observedAt:new Date(now-600000).toISOString(),windowSeconds:604800,resetsAt:new Date(now+7200000).toISOString()}]};
const stalePartialView={target,current:{kind:'available',snapshot:stalePartialSnapshot},lastSnapshot:stalePartialSnapshot,freshness:'stale',connectivity:'online'};
const stalePartialNative={version:1,attribution:{sessionId:'stale-partial',deviceId:target.deviceId,sourceBindingId:target.sourceBindingId,agent:'test-runtime',channel:'native',nativeMode:'subscription',quotaTarget:target,observedAt,model:{id:'model-a',basis:'selected',observedAt}},quotaVisibility:'visible',view:stalePartialView,canRefresh:true};
const staleMatchedSnapshot={version:1,target,label:'Profile A',observedAt:new Date(now-600000).toISOString(),completeness:'partial',windows:[
{id:'long-matched',label:'Gemini Models · Very Long Weekly Limit Remaining Label',metric:{kind:'percent',usedPercent:38,remainingPercent:62},modelMatch:{kind:'all'},source:'active',observedAt:new Date(now-600000).toISOString(),windowSeconds:604800,resetsAt:new Date(now+7200000).toISOString()}]};
const staleMatchedView={target,current:{kind:'available',snapshot:staleMatchedSnapshot},lastSnapshot:staleMatchedSnapshot,freshness:'stale',connectivity:'online'};
const staleMatchedNative={version:1,attribution:{sessionId:'stale-matched',deviceId:target.deviceId,sourceBindingId:target.sourceBindingId,agent:'test-runtime',channel:'native',nativeMode:'subscription',quotaTarget:target,observedAt,model:{id:'model-a',basis:'selected',observedAt}},quotaVisibility:'visible',view:staleMatchedView,canRefresh:true};
const longGatewayProvider={version:1,attribution:{sessionId:'long-provider',deviceId:target.deviceId,sourceBindingId:target.sourceBindingId,agent:'test-runtime',channel:'provider',providerId:'enterprise-gw',providerLabel:'Enterprise Multi-Region Gateway Channel Long Name',observedAt},quotaVisibility:'unavailable',canRefresh:false};
const client={requestJson:async(path,init)=>{
window.calls.push(path);
if(path.includes('/sessions/long-provider/quota'))return longGatewayProvider;
if(path.includes('/sessions/stale-partial/quota'))return stalePartialNative;
if(path.includes('/sessions/stale-matched/quota'))return staleMatchedNative;
if(path.includes('/sessions/proxy/quota'))return proxy;
if(path.includes('/sessions/missing-provenance/quota'))return missingProvenance;
if(path.includes('/sessions/conflict/quota'))return conflict;
if(path.includes('/sessions/source-unavailable/quota'))return sourceUnavailable;
if(path.includes('/sessions/failing/quota'))throw new Error('Quota endpoint failed');
if(path.includes('/sessions/')&&path.endsWith('/quota'))return native;
if(path==='/api/plugins/usage/quota')return {version:1,devices:[{deviceId:'device-a',deviceName:'Device A',online:true,status:'ready',views:[view]},{deviceId:'device-b',deviceName:'Device B',online:false,status:'offline',views:[]}]};
if(path.includes('/sessions/'))return {totals:{totalTokens:0,cacheHitRate:0,callCount:0}};
throw new Error('Unexpected path');}};
window.calls=[];
window.revisionMount=()=>{
let resolveOld; window.revisionCalls=[];
const revisionClient={requestJson:async(path)=>{window.revisionCalls.push(path);if(path.includes('/old/'))return new Promise(resolve=>{resolveOld=resolve});return proxy;}};
const r=createRoot(document.getElementById('badge'));
const render=id=>r.render(React.createElement(React.Fragment,null,React.createElement(PierSessionQuotaBadge,{client:revisionClient,sessionId:id}),React.createElement(PierSessionQuotaBadge,{client:revisionClient,sessionId:id})));
render('old');window.changeRevision=()=>render('new');window.resolveOld=()=>resolveOld(native);window.dispose=()=>r.unmount();
};
window.mountVisibility=()=>{
let resolvePending, refreshKey=0;
window.visibilityCalls=[];
const visibilityClient={requestJson:async(path)=>{
window.visibilityCalls.push(path);
if(refreshKey && path.includes('/sessions/failing/quota')){
  return new Promise((resolve,reject)=>{
    window.completeRead=outcome=>{
      if(outcome==='error')reject(new Error('Quota endpoint failed'));
      else {
        const response=outcome==='provider'?proxy:missingProvenance;
        resolve({...response,attribution:{...response.attribution,sessionId:'failing'}});
      }
    };
  });
}
if(path.includes('/sessions/pending/quota'))return new Promise(resolve=>{resolvePending=resolve;});
return client.requestJson(path);
}};
const r=createRoot(document.getElementById('badge'));
const render=id=>r.render(React.createElement(PierSessionQuotaBadge,{client:visibilityClient,sessionId:id,refreshKey}));
render('pending');
window.changeVisibility=render;
window.refreshVisibility=()=>{
  window.completeRead=undefined;
  refreshKey++;render('failing');
};
window.resolvePendingMissing=()=>resolvePending(missingProvenance);
window.disposeVisibility=()=>r.unmount();
};
window.mount=(mode,theme)=>{
window.theme=theme;
if(mode==='react'){const r=createRoot(document.getElementById('badge'));r.render(React.createElement(PierSessionQuotaBadge,{client,sessionId:'native',theme}));window.change=id=>r.render(React.createElement(PierSessionQuotaBadge,{client,sessionId:id,theme}));window.dispose=()=>r.unmount();}
if(mode==='vue'){let app;const render=id=>{if(app)app.unmount();app=createApp({render:()=>h(VueBadge,{client,sessionId:id,theme})});app.mount('#badge');};render('native');window.change=render;window.dispose=()=>app.unmount();}
if(mode==='web'){let registration;const host={request:(...args)=>client.requestJson(...args),getState:()=>({catalogRevision:1}),registerWorkspaceView:()=>()=>{},registerSidePaneTab:()=>()=>{},registerSlot:(_slot,mount)=>{registration=mount(document.getElementById('badge'),{session:{id:'native',updatedAt:observedAt},isEn:false});return()=>registration.dispose();},openWorkspaceView:()=>{},openSidePaneTab:()=>{}};const dispose=register(host);window.change=id=>registration.update({session:{id,updatedAt:observedAt},isEn:false});window.dispose=dispose;}
const overview=createRoot(document.getElementById('overview'));overview.render(React.createElement(PierQuotaOverview,{client,theme}));
};
window.mountHeaderCompact=(theme,sessionId)=>{
const r=createRoot(document.getElementById('header-quota'));
const render=id=>r.render(React.createElement(PierSessionQuotaBadge,{client,sessionId:id,theme}));
render(sessionId||'stale-partial');
window.changeHeaderCompact=render;
window.disposeHeaderCompact=()=>r.unmount();
};
window.mountAuto=()=>{
window.autoCalls=[];
window.autoRequests=[];
let autoOpen=false;
const nowIso=new Date().toISOString();
const autoTargets=[1,2,3,4].map(n=>({deviceId:'dev-auto',sourceBindingId:'runtime.auto000000000000000000a'+n,owner:{kind:'runtime',agent:'agy'},quotaScopeId:'synth-auto-'+n,accountGeneration:'gen-auto-'+n}));
const lockedTarget={deviceId:'dev-auto',sourceBindingId:'runtime.locked00000000000000000bb',owner:{kind:'runtime',agent:'agy'},quotaScopeId:'synth-locked',accountGeneration:'gen-locked'};
const coolingTarget={deviceId:'dev-auto',sourceBindingId:'runtime.cool000000000000000000cc',owner:{kind:'runtime',agent:'agy'},quotaScopeId:'synth-cool',accountGeneration:'gen-cool'};
const makeEstablished=body=>{
const request=JSON.parse(body||'{}');
const target={deviceId:request.deviceId,sourceBindingId:request.sourceBindingId,owner:request.owner,quotaScopeId:'real-'+request.sourceBindingId.slice(-2),accountGeneration:'gen-real'};
return {target,current:{kind:'available',snapshot:{version:1,target,label:'Agy',observedAt:nowIso,completeness:'complete',windows:[{id:'w1',label:'5h窗',metric:{kind:'percent',usedPercent:10,remainingPercent:90},modelMatch:{kind:'all'},source:'active',observedAt:nowIso,windowSeconds:18000}]}},freshness:'fresh',connectivity:'online'};
};
const initialView=target=>({target,current:{kind:'unavailable',reason:'scope-unverified'},capabilities:{active:'supported',passive:false},freshness:'stale',connectivity:'online'});
const coolingView=Object.assign(initialView(coolingTarget),{nextRefreshAt:new Date(Date.now()+60000).toISOString()});
const autoClient={requestJson:async(path,init)=>{
window.autoCalls.push({path,method:init&&init.method,body:init&&init.body});
if(path==='/api/plugins/usage/quota')return {version:1,devices:[{deviceId:'dev-auto',deviceName:'Auto',online:true,status:'ready',views:[...autoTargets.map(initialView),initialView(lockedTarget),coolingView],refreshableTargets:autoTargets.map(quotaTargetKey)}]};
if(path==='/api/plugins/usage/quota/refresh'){
const body=init&&init.body;
if(autoOpen)return Promise.resolve(makeEstablished(body));
return new Promise(resolve=>window.autoRequests.push({body,resolve}));
}
throw new Error('Unexpected auto path '+path);
}};
const root=createRoot(document.getElementById('overview'));
root.render(React.createElement(PierQuotaOverview,{client:autoClient}));
window.resolveAuto=()=>{
autoOpen=true;
const pending=window.autoRequests.splice(0);
for(const request of pending)request.resolve(makeEstablished(request.body));
};
window.disposeAuto=()=>root.unmount();
};
window.mountUnsupported=(theme,pending,locale)=>{
window.__unsupportedClicks=0;
const holder=document.getElementById('card');
holder.className='pier-quota-root';
holder.setAttribute('data-pier-theme',theme||'light');
const unsupportedTarget={deviceId:'dev-runtime',sourceBindingId:'runtime.unsupported000000001',owner:{kind:'runtime',agent:'unsupported-runtime'},quotaScopeId:'synthetic',accountGeneration:'gen'};
const unsupportedView={target:unsupportedTarget,current:{kind:'unavailable',reason:'unsupported'},capabilities:{active:'unsupported',passive:false},freshness:'stale',connectivity:'online'};
const root=createRoot(document.getElementById('card'));
root.render(React.createElement(PierQuotaCard,{view:unsupportedView,locale:locale||'zh',now:Date.now(),pending:Boolean(pending),canRefresh:false,onRefresh:()=>{window.__unsupportedClicks+=1;}}));
window.disposeUnsupported=()=>root.unmount();
};
window.mountShared=(theme,locale,separate)=>{
window.sharedRefreshCalls=[];
const nowIso=new Date().toISOString();
const cliTarget={deviceId:'dev-shared',sourceBindingId:'agy.aaaaaaaaaaaaaaaaaaaaaaaa',owner:{kind:'runtime',agent:'agy'},quotaScopeId:'shared-agy-scope',accountGeneration:'shared-gen-1'};
const appTarget={deviceId:'dev-shared',sourceBindingId:'agy-app.bbbbbbbbbbbbbbbbbbbbbbbb',owner:{kind:'runtime',agent:'agy-app'},quotaScopeId:separate?'distinct-app-scope':'shared-agy-scope',accountGeneration:separate?'distinct-gen-2':'shared-gen-1'};
const makeView=(target,label,remaining)=>({target,capabilities:{active:'supported',passive:false},current:{kind:'available',snapshot:{version:1,target,label,observedAt:nowIso,completeness:'complete',windows:[{id:'Gemini Models:gemini-weekly',label:'Gemini Models · Weekly Limit Remaining',metric:{kind:'percent',usedPercent:100-remaining,remainingPercent:remaining},modelMatch:{kind:'group',groupId:'Gemini Models'},source:'active',observedAt:nowIso,windowSeconds:604800,resetsAt:new Date(Date.now()+86400000*5).toISOString()}]}},freshness:'fresh',connectivity:'online',fetchedAt:nowIso});
const sharedClient={requestJson:async(path,init)=>{
if(path==='/api/plugins/usage/quota')return {version:1,devices:[{deviceId:'dev-shared',deviceName:'Shared Box',online:true,status:'ready',views:[makeView(cliTarget,'Agy CLI',83),makeView(appTarget,'Agy App',separate?55:83)],refreshableTargets:[quotaTargetKey(cliTarget),quotaTargetKey(appTarget)]}]};
if(path==='/api/plugins/usage/quota/refresh'){
window.sharedRefreshCalls.push(JSON.parse(init&&init.body||'{}'));
return makeView(cliTarget,'Agy CLI',72);
}
throw new Error('Unexpected shared path '+path);
}};
const root=createRoot(document.getElementById('overview'));
root.render(React.createElement(PierQuotaOverview,{client:sharedClient,theme,locale:locale||'zh'}));
window.disposeShared=()=>root.unmount();
};
window.mountSharedInitial=()=>{
window.sharedInitialRefreshCalls=[];
const nowIso=new Date().toISOString();
const cliTarget={deviceId:'dev-init',sourceBindingId:'agy.aaaaaaaaaaaaaaaaaaaaaaaa',owner:{kind:'runtime',agent:'agy'},quotaScopeId:'verified-cold-scope',accountGeneration:'gen-cold-1'};
const appTarget={deviceId:'dev-init',sourceBindingId:'agy-app.bbbbbbbbbbbbbbbbbbbbbbbb',owner:{kind:'runtime',agent:'agy-app'},quotaScopeId:'verified-cold-scope',accountGeneration:'gen-cold-1'};
const coldView=target=>({target,capabilities:{active:'supported',passive:false},current:{kind:'unavailable',reason:'not-observed'},freshness:'stale',connectivity:'online'});
const establishedView=target=>({target,capabilities:{active:'supported',passive:false},current:{kind:'available',snapshot:{version:1,target,label:target.owner.agent==='agy'?'Agy CLI':'Agy App',observedAt:nowIso,completeness:'complete',windows:[{id:'w1',label:'Weekly',metric:{kind:'percent',usedPercent:15,remainingPercent:85},modelMatch:{kind:'all'},source:'active',observedAt:nowIso,windowSeconds:604800}]}},freshness:'fresh',connectivity:'online',fetchedAt:nowIso});
const initClient={requestJson:async(path,init)=>{
if(path==='/api/plugins/usage/quota')return {version:1,devices:[{deviceId:'dev-init',deviceName:'Init Box',online:true,status:'ready',views:[coldView(cliTarget),coldView(appTarget)],refreshableTargets:[quotaTargetKey(cliTarget),quotaTargetKey(appTarget)]}]};
if(path==='/api/plugins/usage/quota/refresh'){
const req=JSON.parse(init&&init.body||'{}');
window.sharedInitialRefreshCalls.push(req);
return establishedView(req.owner.agent==='agy'?cliTarget:appTarget);
}
throw new Error('Unexpected init path '+path);
}};
const root=createRoot(document.getElementById('overview'));
root.render(React.createElement(PierQuotaOverview,{client:initClient,theme:'light',locale:'zh'}));
window.disposeSharedInitial=()=>root.unmount();
};
window.mountCompactGrid=(theme,locale)=>{
const nowIso=new Date().toISOString();
const mkTarget=(agent,idx)=>({deviceId:'dev-dense',sourceBindingId:agent+'.'+String(idx).repeat(24),owner:{kind:'runtime',agent},quotaScopeId:'scope-'+agent,accountGeneration:'gen-'+idx});
const agyT=mkTarget('agy',1);
const codexT=mkTarget('codex',2);
const claudeT=mkTarget('claude-code',3);
const agyView={
  target:agyT,
  capabilities:{active:'supported',passive:false},
  current:{kind:'available',snapshot:{
    version:1,target:agyT,label:'Agy',observedAt:nowIso,completeness:'complete',
    plan:{id:'ultra',label:'Ultra'},
    windows:[
      {id:'g-week',label:'Gemini Models · Weekly Limit Remaining',state:'exhausted',metric:{kind:'percent',usedPercent:100,remainingPercent:0},modelMatch:{kind:'group',groupId:'Gemini Models'},source:'active',observedAt:nowIso,windowSeconds:604800,resetsAt:new Date(Date.now()+86400000*4).toISOString()},
      {id:'g-5h',label:'Gemini Models · Five Hour Limit Remaining',state:'disabled',metric:{kind:'percent',usedPercent:0,remainingPercent:100},modelMatch:{kind:'group',groupId:'Gemini Models'},source:'active',observedAt:nowIso,windowSeconds:18000},
      {id:'cg-week',label:'Claude and GPT models · Weekly Limit Remaining',state:'allowed',metric:{kind:'percent',usedPercent:35,remainingPercent:65},modelMatch:{kind:'group',groupId:'Claude and GPT'},source:'active',observedAt:nowIso,windowSeconds:604800,resetsAt:new Date(Date.now()+86400000*3).toISOString()},
      {id:'cg-5h',label:'Claude and GPT models · Five Hour Limit Remaining',state:'warning',metric:{kind:'percent',usedPercent:82,remainingPercent:18},modelMatch:{kind:'group',groupId:'Claude and GPT'},source:'active',observedAt:nowIso,windowSeconds:18000,resetsAt:new Date(Date.now()+3600000*3).toISOString()},
    ],
  }},
  freshness:'fresh',connectivity:'online',fetchedAt:nowIso,
};
const codexView={
  target:codexT,
  capabilities:{active:'supported',passive:false},
  current:{kind:'available',snapshot:{
    version:1,target:codexT,label:'Codex',observedAt:nowIso,completeness:'complete',
    windows:[
      {id:'c-5h',label:'5-hour',state:'allowed',metric:{kind:'percent',usedPercent:20,remainingPercent:80},modelMatch:{kind:'all'},source:'active',observedAt:nowIso,windowSeconds:18000,resetsAt:new Date(Date.now()+3600000*2).toISOString()},
      {id:'c-7d',label:'7-day',state:'allowed',metric:{kind:'percent',usedPercent:45,remainingPercent:55},modelMatch:{kind:'all'},source:'active',observedAt:nowIso,windowSeconds:604800,resetsAt:new Date(Date.now()+86400000*5).toISOString()},
    ],
  }},
  freshness:'fresh',connectivity:'online',fetchedAt:nowIso,
};
const claudeView={
  target:claudeT,
  capabilities:{active:'supported',passive:false},
  current:{kind:'available',snapshot:{
    version:1,target:claudeT,label:'Claude Code',observedAt:nowIso,completeness:'complete',
    windows:[
      {id:'cc-day',label:'Daily Limit Remaining',state:'allowed',metric:{kind:'percent',usedPercent:10,remainingPercent:90},modelMatch:{kind:'all'},source:'active',observedAt:nowIso,windowSeconds:86400,resetsAt:new Date(Date.now()+3600000*8).toISOString()},
    ],
  }},
  freshness:'fresh',connectivity:'online',fetchedAt:nowIso,
};
const denseClient={requestJson:async(path)=>{
  if(path==='/api/plugins/usage/quota')return {version:1,devices:[{deviceId:'dev-dense',deviceName:'Workstation',online:true,status:'ready',views:[agyView,codexView,claudeView],refreshableTargets:[quotaTargetKey(agyT),quotaTargetKey(codexT),quotaTargetKey(claudeT)]}]};
  throw new Error('Unexpected dense path '+path);
}};
const root=createRoot(document.getElementById('overview'));
root.render(React.createElement(PierQuotaOverview,{client:denseClient,theme,locale:locale||'zh'}));
window.disposeCompactGrid=()=>root.unmount();
};
`;

test(
  'quota UI: Web/React/Vue light/dark desktop and 390px touch, keyboard and lifecycle',
  { timeout: 120_000 },
  async () => {
    const bundle = await build({
      stdin: { contents: browserSource, resolveDir: root, loader: 'tsx' },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      nodePaths: [resolve(root, 'plugins/usage/node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = await readQuotaCss();
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    await mkdir(resolve(root, 'dist/quota-visual'), { recursive: true });
    try {
      for (const mode of ['web', 'react', 'vue'])
        for (const theme of ['light', 'dark'])
          for (const width of [1440, 390]) {
            const context = await browser.newContext({
              viewport: { width, height: 900 },
              hasTouch: width === 390,
            });
            const page = await context.newPage();
            const errors: string[] = [];
            page.on('pageerror', (error) => errors.push(error.message));
            try {
              await page.setContent(
                `<html style="color-scheme:${theme}"><head><style>${css}</style></head><body style="margin:12px;background:${theme === 'dark' ? '#18181b' : '#fff'}"><div id="badge"></div><div id="overview"></div></body></html>`,
              );
              await page.addScriptTag({ content: bundle.outputFiles[0].text });
              await page.evaluate(
                ({ mode, theme }) => {
                  (window as unknown as { mount(mode: string, theme: string): void }).mount(
                    mode,
                    theme,
                  );
                },
                { mode, theme },
              );
              const badge = page.getByTestId('pier-session-quota-badge');
              await badge.waitFor();
              await page.waitForFunction(() =>
                document
                  .querySelector('[data-testid="pier-session-quota-badge"]')
                  ?.textContent?.includes('剩75%'),
              );
              assert.match(await badge.innerText(), /原生 · 剩75% · 1d后刷新/);
              assert.match(
                (await badge.getAttribute('title')) ?? '',
                /原生 · 剩75% · 7d窗 · 1d后刷新/,
              );
              assert.equal(
                await badge.getAttribute('aria-label'),
                await badge.getAttribute('title'),
              );
              if (width === 390) await badge.tap();
              else {
                await badge.focus();
                await badge.press('Enter');
              }
              const popover = page.locator('.pier-quota-popover:popover-open');
              await popover.waitFor();
              assert.equal(await popover.getByRole('progressbar').count(), 2);
              assert.equal(
                await popover.getByRole('button', { name: '手动刷新额度' }).isDisabled(),
                true,
              );
              assert.match(await popover.innerText(), /UTC:/);
              await page.screenshot({
                path: resolve(root, `dist/quota-visual/${mode}-${theme}-${width}-open.png`),
                fullPage: true,
              });
              await page.keyboard.press('Escape');
              assert.equal(await popover.count(), 0);
              assert.equal(
                await badge.evaluate((element) => document.activeElement === element),
                true,
                'Escape restores trigger focus',
              );
              await badge.focus();
              await badge.press('Space');
              await page.locator('.pier-quota-popover:popover-open').waitFor();
              await page
                .locator('.pier-quota-popover:popover-open')
                .getByRole('button', { name: '关闭', exact: true })
                .click();
              assert.equal(await page.locator('.pier-quota-popover:popover-open').count(), 0);
              const deviceSwitcher = page.getByTestId('quota-device-switcher');
              await deviceSwitcher.waitFor();
              assert.match(await deviceSwitcher.innerText(), /Device A/);
              await page.locator('.pier-quota-card summary').click();
              const bounds = await page.getByTestId('pier-quota-overview').boundingBox();
              assert.ok(bounds && bounds.width <= width - 24, 'overview fits viewport');
              const buttonBounds = await badge.boundingBox();
              assert.ok(buttonBounds && buttonBounds.height >= 44, 'touch target at least 44px');
              await page.screenshot({
                path: resolve(root, `dist/quota-visual/${mode}-${theme}-${width}.png`),
                fullPage: true,
              });
              await page.evaluate(() =>
                (window as unknown as { change(id: string): void }).change('proxy'),
              );
              await page.waitForFunction(
                () =>
                  document.querySelector('[data-testid="pier-session-quota-badge"]')
                    ?.textContent === 'Custom gateway',
              );
              assert.equal(await badge.innerText(), 'Custom gateway');
              await page.evaluate(() => (window as unknown as { dispose(): void }).dispose());
              await page.waitForFunction(
                () => !document.querySelector('[data-testid="pier-session-quota-badge"]'),
              );
              assert.deepEqual(errors, []);
            } finally {
              await context.close();
            }
          }
    } finally {
      await browser.close();
    }
  },
);

test(
  'quota hook deduplicates concurrent badges and ignores aborted older session results',
  { timeout: 30_000 },
  async () => {
    const bundle = await build({
      stdin: { contents: browserSource, resolveDir: root, loader: 'tsx' },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      nodePaths: [resolve(root, 'plugins/usage/node_modules')],
      define: { 'process.env.NODE_ENV': '\"production\"' },
    });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    try {
      const page = await browser.newPage();
      await page.setContent('<div id="badge"></div>');
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.evaluate(() => (window as unknown as { revisionMount(): void }).revisionMount());
      await page.waitForFunction(
        () => (window as unknown as { revisionCalls: string[] }).revisionCalls.length === 1,
      );
      assert.equal(
        await page.getByTestId('pier-session-quota-badge').count(),
        0,
        'initial loading must not flash unverified channel badge',
      );
      await page.evaluate(() => (window as unknown as { changeRevision(): void }).changeRevision());
      await page.waitForFunction(() => {
        const badges = [...document.querySelectorAll('[data-testid="pier-session-quota-badge"]')];
        return (
          badges.length === 2 && badges.every((element) => element.textContent === 'Custom gateway')
        );
      });
      assert.equal(await page.getByTestId('pier-session-quota-badge').count(), 2);
      assert.equal(
        await page.evaluate(
          () => (window as unknown as { revisionCalls: string[] }).revisionCalls.length,
        ),
        2,
      );
      await page.evaluate(async () => {
        (window as unknown as { resolveOld(): void }).resolveOld();
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      assert.deepEqual(await page.getByTestId('pier-session-quota-badge').allTextContents(), [
        'Custom gateway',
        'Custom gateway',
      ]);
      await page.evaluate(() => (window as unknown as { dispose(): void }).dispose());
    } finally {
      await browser.close();
    }
  },
);

test(
  'quota badge hides loading and missing-provenance noise while keeping conflict, source-unavailable, and error states visible',
  { timeout: 30_000 },
  async () => {
    const bundle = await build({
      stdin: { contents: browserSource, resolveDir: root, loader: 'tsx' },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      nodePaths: [resolve(root, 'plugins/usage/node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = await readQuotaCss();
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 900 }, hasTouch: true });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setContent(
        `<html><head><style>${css}</style></head><body style="margin:12px"><div id="badge"></div></body></html>`,
      );
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.evaluate(() =>
        (window as unknown as { mountVisibility(): void }).mountVisibility(),
      );
      await page.waitForFunction(
        () => (window as unknown as { visibilityCalls: string[] }).visibilityCalls.length === 1,
      );
      // 1) Pending initial load renders nothing.
      assert.equal(await page.getByTestId('pier-session-quota-badge').count(), 0);

      // 2) missing-provenance + unavailable stays silently hidden.
      await page.evaluate(async () => {
        (window as unknown as { resolvePendingMissing(): void }).resolvePendingMissing();
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      assert.equal(await page.getByTestId('pier-session-quota-badge').count(), 0);

      // 3) conflict still renders with the standalone >= 44px touch target.
      await page.evaluate(() =>
        (window as unknown as { changeVisibility(id: string): void }).changeVisibility('conflict'),
      );
      const badge = page.getByTestId('pier-session-quota-badge');
      await badge.waitFor();
      assert.equal(await badge.innerText(), '通道待确认');
      const conflictBounds = await badge.boundingBox();
      assert.ok(
        conflictBounds && conflictBounds.height >= 44,
        'standalone conflict badge keeps >= 44px touch target',
      );

      // 4) source-unavailable still renders.
      await page.evaluate(() =>
        (window as unknown as { changeVisibility(id: string): void }).changeVisibility(
          'source-unavailable',
        ),
      );
      await page.waitForFunction(
        () => (window as unknown as { visibilityCalls: string[] }).visibilityCalls.length === 3,
      );
      await badge.waitFor();
      assert.equal(await badge.innerText(), '通道待确认');

      // 5) Switching to missing-provenance hides the badge again.
      await page.evaluate(() =>
        (window as unknown as { changeVisibility(id: string): void }).changeVisibility(
          'missing-provenance',
        ),
      );
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="pier-session-quota-badge"]'),
      );
      assert.equal(await page.getByTestId('pier-session-quota-badge').count(), 0);

      // 6) Fetch error state remains visible with concise error text (never "陈旧").
      await page.evaluate(() =>
        (window as unknown as { changeVisibility(id: string): void }).changeVisibility('failing'),
      );
      await badge.waitFor();
      assert.match(await badge.innerText(), /通道待确认 · 读取失败/);
      assert.doesNotMatch(await badge.innerText(), /陈旧/);

      // Catalog/detail invalidation is not a new session. Check every pending frame
      // and commit the actual failure, recovery and loss of provenance in turn.
      type VisibilityHarness = {
        refreshVisibility(): void;
        completeRead?(outcome: 'error' | 'provider' | 'missing'): void;
      };
      for (const [before, outcome, after] of [
        ['通道待确认 · 读取失败', 'error', '通道待确认 · 读取失败'],
        ['通道待确认 · 读取失败', 'provider', 'Custom gateway'],
        ['Custom gateway', 'error', '通道待确认 · 读取失败'],
        ['通道待确认 · 读取失败', 'missing', null],
      ] as const) {
        await page.evaluate(() => (window as unknown as VisibilityHarness).refreshVisibility());
        await page.waitForFunction(
          () => typeof (window as unknown as VisibilityHarness).completeRead === 'function',
        );
        const samples = await page.evaluate(async () => {
          const frames: (string | null)[] = [];
          for (let i = 0; i < 4; i++) {
            await new Promise(requestAnimationFrame);
            frames.push(document.querySelector('.pier-quota-badge')?.textContent ?? null);
          }
          return frames;
        });
        assert.deepEqual(samples, [before, before, before, before]);
        await page.evaluate((result) => {
          (window as unknown as VisibilityHarness).completeRead!(result);
        }, outcome);
        await page.waitForFunction(
          (text) => (document.querySelector('.pier-quota-badge')?.textContent ?? null) === text,
          after,
        );
      }

      await page.evaluate(() =>
        (window as unknown as { disposeVisibility(): void }).disposeVisibility(),
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  },
);

test(
  'quota UI: authorized cold scopes drain a bounded two-worker queue once; locked and cooling targets are never probed',
  { timeout: 60_000 },
  async () => {
    const bundle = await build({
      stdin: { contents: browserSource, resolveDir: root, loader: 'tsx' },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      nodePaths: [resolve(root, 'plugins/usage/node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = await readQuotaCss();
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setContent(
        `<html><head><style>${css}</style></head><body style="margin:12px;background:#fff"><div id="overview"></div></body></html>`,
      );
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.evaluate(() => (window as unknown as { mountAuto(): void }).mountAuto());
      const cards = page.getByTestId('pier-quota-card');
      const attentionItems = page.getByTestId('quota-attention-item');
      await attentionItems.first().waitFor();
      assert.equal(
        await attentionItems.first().getAttribute('title'),
        '账户归属待确认，首次读取后显示额度',
      );
      const refreshSources = async (): Promise<string[]> =>
        page.evaluate(() =>
          (
            window as unknown as {
              autoCalls: Array<{ path: string; method?: string; body?: string }>;
            }
          ).autoCalls
            .filter((call) => call.path.includes('/quota/refresh'))
            .map((call) => {
              try {
                return JSON.parse(call.body ?? '{}').sourceBindingId as string;
              } catch {
                return '';
              }
            }),
        );
      // Concurrency is bounded to two: only the first two authorized targets
      // are in flight while their responses are held open.
      await page.waitForFunction(
        () =>
          (
            window as unknown as {
              autoCalls: Array<{ path: string }>;
            }
          ).autoCalls.filter((call) => call.path.includes('/quota/refresh')).length === 2,
      );
      const inFlight = await refreshSources();
      assert.deepEqual(
        [...inFlight].sort(),
        [
          'runtime.auto000000000000000000a1',
          'runtime.auto000000000000000000a2',
          'runtime.auto000000000000000000a3',
          'runtime.auto000000000000000000a4',
        ].slice(0, 2),
      );
      assert.equal(
        await page.evaluate(
          () =>
            (
              window as unknown as {
                autoCalls: Array<{ path: string; method?: string }>;
              }
            ).autoCalls.filter(
              (call) => call.path.includes('/quota/refresh') && call.method === 'POST',
            ).length,
        ),
        2,
      );
      assert.equal(
        await page.evaluate(
          () =>
            (window as unknown as { autoCalls: Array<{ path: string }> }).autoCalls.filter(
              (call) => call.path === '/api/plugins/usage/quota',
            ).length,
        ),
        1,
      );

      // Release the first pair; the mount-scoped queue must drain the remaining
      // two even though each replacement updates the overview data.
      await page.evaluate(() => (window as unknown as { resolveAuto(): void }).resolveAuto());
      await page.waitForFunction(
        () =>
          (
            window as unknown as {
              autoCalls: Array<{ path: string }>;
            }
          ).autoCalls.filter((call) => call.path.includes('/quota/refresh')).length === 4,
      );
      const sources = await refreshSources();
      assert.deepEqual([...sources].sort(), [
        'runtime.auto000000000000000000a1',
        'runtime.auto000000000000000000a2',
        'runtime.auto000000000000000000a3',
        'runtime.auto000000000000000000a4',
      ]);
      assert.ok(
        !sources.some((id) => id.includes('locked') || id.includes('cool')),
        'locked and cooling targets are never probed',
      );
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid="pier-quota-card"][data-state="available"]')
            .length >= 2 && document.querySelector('[data-testid="quota-more-runtimes"]') !== null,
      );
      await page.getByTestId('quota-more-runtimes').click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid="pier-quota-card"][data-state="available"]')
            .length === 4,
      );
      const availableLabels = await page
        .locator('[data-testid="pier-quota-card"][data-state="available"] header .pier-q-name')
        .allTextContents();
      assert.deepEqual(availableLabels, ['Agy', 'Agy', 'Agy', 'Agy']);
      assert.equal(await cards.first().getAttribute('data-state'), 'available');
      await new Promise((resolve) => setTimeout(resolve, 400));
      const refreshCountAfter = await page.evaluate(
        () =>
          (
            window as unknown as {
              autoCalls: Array<{ path: string }>;
            }
          ).autoCalls.filter((call) => call.path.includes('/quota/refresh')).length,
      );
      assert.equal(refreshCountAfter, 4, 'the auto path must not loop after establishment');
      assert.deepEqual(errors, []);
      await page.evaluate(() => (window as unknown as { disposeAuto(): void }).disposeAuto());
    } finally {
      await browser.close();
    }
  },
);

test(
  'quota UI: unsupported runtime is a neutral non-error card in light/dark, never stale, spinner or alert',
  { timeout: 90_000 },
  async () => {
    const bundle = await build({
      stdin: { contents: browserSource, resolveDir: root, loader: 'tsx' },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      nodePaths: [resolve(root, 'plugins/usage/node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = await readQuotaCss();
    await mkdir(resolve(root, 'dist/quota-visual'), { recursive: true });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    try {
      for (const theme of ['light', 'dark'] as const) {
        const page = await browser.newPage({ viewport: { width: 420, height: 720 } });
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.setContent(
          `<html style="color-scheme:${theme}"><head><style>${css}</style></head>` +
            `<body style="margin:12px;background:${theme === 'dark' ? '#18181b' : '#ffffff'}"><div id="card"></div></body></html>`,
        );
        await page.addScriptTag({ content: bundle.outputFiles[0].text });
        // Even if a parent ever marks the target pending, an unsupported
        // capability must not render the "Reading…/观测中" spinner label.
        await page.evaluate(
          ({ theme }) => {
            (
              window as unknown as {
                mountUnsupported: (theme: string, pending: boolean, locale?: string) => void;
              }
            ).mountUnsupported(theme, true, 'zh');
          },
          { theme },
        );
        const card = page.getByTestId('pier-quota-card');
        await card.waitFor();
        const state = card.locator('.pier-quota-state');
        await state.waitFor();
        const text = (await state.innerText()).trim();
        assert.match(text, /不支持额度查询/);
        assert.match(text, /非观测故障/);
        assert.ok(
          !text.includes('陈旧') && !text.includes('缓存数据'),
          `unsupported must not read as stale/cached: ${text}`,
        );
        assert.equal(await state.getAttribute('data-tone'), 'neutral');
        assert.equal(await state.getAttribute('data-reason'), 'unsupported');

        const color = await state.evaluate((element) => getComputedStyle(element).color);
        assert.equal(
          color,
          theme === 'light' ? 'rgb(82, 82, 91)' : 'rgb(161, 161, 170)',
          `neutral muted text in ${theme}`,
        );
        assert.notEqual(color, 'rgb(185, 28, 28)', 'must not use critical red in light');
        assert.notEqual(color, 'rgb(248, 113, 113)', 'must not use critical red in dark');

        const refresh = card.getByTestId('quota-card-refresh');
        assert.equal(await refresh.isDisabled(), true, 'unsupported refresh is disabled');
        const buttonName = (await refresh.getAttribute('aria-label')) ?? '';
        assert.match(buttonName, /不支持/);
        assert.ok(
          !buttonName.includes('观测中') && !buttonName.includes('Reading'),
          `no loading label for unsupported: ${buttonName}`,
        );
        assert.equal(await card.getByRole('alert').count(), 0, 'unsupported is not an alert');

        await page.screenshot({
          path: resolve(root, `dist/quota-visual/unsupported-${theme}.png`),
          fullPage: true,
        });
        assert.deepEqual(errors, []);
        await page.close();
      }

      const page = await browser.newPage({ viewport: { width: 420, height: 720 } });
      await page.setContent(
        `<html style="color-scheme:light"><head><style>${css}</style></head><body style="margin:12px"><div id="card"></div></body></html>`,
      );
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.evaluate(() => {
        (
          window as unknown as {
            mountUnsupported: (theme: string, pending: boolean, locale?: string) => void;
          }
        ).mountUnsupported('light', false, 'en');
      });
      const text = (
        await page.getByTestId('pier-quota-card').locator('.pier-quota-state').innerText()
      ).trim();
      assert.match(text, /Quota reads are unsupported/i);
      assert.match(text, /not an error/i);
      assert.ok(!/stale/i.test(text), `english unsupported must not say stale: ${text}`);
      await page.close();
    } finally {
      await browser.close();
    }
  },
);

test(
  'shared Agy account pool collapses into one card, filters by either channel, refreshes once, and renders cleanly in light/dark at 1440px and 390px',
  { timeout: 90_000 },
  async () => {
    const bundle = await build({
      stdin: { contents: browserSource, resolveDir: root, loader: 'tsx' },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      nodePaths: [resolve(root, 'plugins/usage/node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = await readQuotaCss();
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    await mkdir(resolve(root, 'dist/quota-visual'), { recursive: true });
    try {
      for (const theme of ['light', 'dark'] as const) {
        for (const width of [1440, 390] as const) {
          const context = await browser.newContext({
            viewport: { width, height: 844 },
            hasTouch: width === 390,
          });
          const page = await context.newPage();
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          try {
            await page.setContent(
              `<html style="color-scheme:${theme}"><head><style>${css}</style></head><body style="margin:12px;background:${theme === 'dark' ? '#18181b' : '#fff'}"><div id="overview"></div></body></html>`,
            );
            await page.addScriptTag({ content: bundle.outputFiles[0].text });
            await page.evaluate(
              ({ theme }) => {
                (
                  window as unknown as {
                    mountShared(theme: string, locale: string, separate: boolean): void;
                  }
                ).mountShared(theme, 'zh', false);
              },
              { theme },
            );
            const cards = page.getByTestId('pier-quota-card');
            await cards.first().waitFor();
            assert.equal(await cards.count(), 1, 'shared pool merges into exactly one card');
            assert.equal(await cards.first().locator('.pier-q-name').innerText(), 'Agy');
            assert.equal(
              await cards.first().getByTestId('quota-shared-badge').innerText(),
              'Agy App + Agy CLI 共用',
            );

            // Expand diagnostics and verify both source bindings are visible.
            await cards.first().locator('.pier-q-diag > summary').click();
            const diagText = await cards.first().getByTestId('quota-shared-bindings').innerText();
            assert.match(diagText, /agy\.aaaaaaaaaaaaaaaaaaaaaaaa/);
            assert.match(diagText, /agy-app\.bbbbbbbbbbbbbbbbbbbbbbbb/);

            // Channel filter matches the shared card for both agy and agy-app.
            const channelTrigger = page.getByRole('combobox', { name: '通道' });
            await channelTrigger.click();
            await page.getByRole('option', { name: 'agy-app', exact: true }).click();
            assert.equal(await cards.count(), 1, 'filtering by agy-app still shows shared card');
            await channelTrigger.click();
            await page.getByRole('option', { name: 'agy', exact: true }).click();
            assert.equal(await cards.count(), 1, 'filtering by agy still shows shared card');

            // Clicking refresh triggers one request and updates percentage from 83% -> 72%.
            await cards.first().getByTestId('quota-card-refresh').click();
            await page.waitForFunction(() =>
              document
                .querySelector('[data-testid="pier-quota-card"]')
                ?.textContent?.includes('72%'),
            );
            const refreshCount = await page.evaluate(
              () =>
                (window as unknown as { sharedRefreshCalls: unknown[] }).sharedRefreshCalls.length,
            );
            assert.equal(refreshCount, 1, 'single refresh updates the shared card once');

            // Verify zero horizontal overflow at both desktop and 390px mobile viewports.
            const overflow = await page.evaluate(() => ({
              docOverflow:
                document.documentElement.scrollWidth > document.documentElement.clientWidth,
              cardRect: document
                .querySelector('[data-testid="pier-quota-card"]')
                ?.getBoundingClientRect(),
              viewport: window.innerWidth,
            }));
            assert.equal(
              overflow.docOverflow,
              false,
              `no horizontal overflow at ${width}px ${theme}`,
            );
            assert.ok(
              overflow.cardRect && overflow.cardRect.right <= overflow.viewport,
              `card fits inside ${width}px viewport`,
            );

            await page.screenshot({
              path: resolve(root, `dist/quota-visual/shared-agy-${theme}-${width}.png`),
              fullPage: true,
            });
            assert.deepEqual(errors, []);
          } finally {
            await context.close();
          }
        }
      }

      // Distinct scopes never merge; English locale renders "Shared by Agy App & Agy CLI".
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      try {
        await page.setContent(
          `<html style="color-scheme:light"><head><style>${css}</style></head><body style="margin:12px"><div id="overview"></div></body></html>`,
        );
        await page.addScriptTag({ content: bundle.outputFiles[0].text });
        await page.evaluate(() => {
          (
            window as unknown as {
              mountShared(theme: string, locale: string, separate: boolean): void;
            }
          ).mountShared('light', 'en', true);
        });
        await page.getByTestId('pier-quota-card').first().waitFor();
        assert.equal(
          await page.getByTestId('pier-quota-card').count(),
          2,
          'distinct scopes stay separate cards',
        );
        assert.equal(await page.getByTestId('quota-shared-badge').count(), 0);

        await page.evaluate(() => {
          (window as unknown as { disposeShared(): void }).disposeShared();
          (
            window as unknown as {
              mountShared(theme: string, locale: string, separate: boolean): void;
            }
          ).mountShared('light', 'en', false);
        });
        await page.getByTestId('quota-shared-badge').waitFor();
        assert.equal(
          await page.getByTestId('quota-shared-badge').innerText(),
          'Shared by Agy App & Agy CLI',
        );

        // P1-6: Cold verified not-observed shared pool auto-establishes with exactly ONE refresh request.
        await page.evaluate(() => {
          (window as unknown as { disposeShared(): void }).disposeShared();
          (window as unknown as { mountSharedInitial(): void }).mountSharedInitial();
        });
        await page.waitForFunction(() =>
          document.querySelector('[data-testid="pier-quota-card"]')?.textContent?.includes('85%'),
        );
        assert.equal(await page.getByTestId('pier-quota-card').count(), 1);
        const initRefreshCount = await page.evaluate(
          () =>
            (window as unknown as { sharedInitialRefreshCalls: unknown[] })
              .sharedInitialRefreshCalls.length,
        );
        assert.equal(initRefreshCount, 1, 'shared cold not-observed pool auto-establishes once');
      } finally {
        await page.close();
      }
    } finally {
      await browser.close();
    }
  },
);

test(
  'header quota capsule stays compact on desktop & 390px light/dark without crowding sibling context pill, and keeps cached/partial details in hover and popover',
  { timeout: 90_000 },
  async () => {
    const bundle = await build({
      stdin: { contents: browserSource, resolveDir: root, loader: 'tsx' },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      nodePaths: [resolve(root, 'plugins/usage/node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = await readQuotaCss();
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    try {
      for (const theme of ['light', 'dark'] as const) {
        for (const width of [1440, 390] as const) {
          const context = await browser.newContext({
            viewport: { width, height: 844 },
            hasTouch: width === 390,
          });
          const page = await context.newPage();
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          try {
            await page.setContent(
              `<html style="color-scheme:${theme}"><head><style>${css}
              .mock-thread-plugins { display:flex; align-items:center; gap:4px; max-width:240px; overflow:clip; border:1px solid #8884; padding:2px; }
              .mock-slot { display:contents; }
              .mock-ctx-pill { flex:none; white-space:nowrap; font-size:11px; padding:3px 8px; border-radius:999px; border:1px solid #8886; }
              </style></head><body style="margin:12px;background:${theme === 'dark' ? '#18181b' : '#fff'}">
                <div class="mock-thread-plugins" data-pier-header-density="inline">
                  <div class="mock-slot" data-pier-slot="session.header.actions">
                    <div id="header-quota" style="display:contents"></div>
                    <span class="mock-ctx-pill" data-testid="sibling-ctx-pill">19.4%</span>
                  </div>
                </div>
              </body></html>`,
            );
            await page.addScriptTag({ content: bundle.outputFiles[0].text });
            await page.evaluate(
              ({ theme }) => {
                (
                  window as unknown as {
                    mountHeaderCompact(theme: string, sessionId: string): void;
                  }
                ).mountHeaderCompact(theme, 'stale-partial');
              },
              { theme },
            );

            const badge = page.getByTestId('pier-session-quota-badge');
            await badge.waitFor();
            const compactText = (await badge.innerText()).trim();
            assert.equal(
              compactText,
              '原生',
              'stale+partial without matched bottleneck stays concise',
            );
            assert.doesNotMatch(compactText, /陈旧|缓存|部分额度未知|stale|partial/i);
            assert.equal(await badge.getAttribute('data-freshness'), 'stale');
            assert.equal(await badge.getAttribute('data-coverage'), 'partial');
            assert.equal(await badge.locator('.pier-quota-dot').count(), 1);
            const fullTitle = (await badge.getAttribute('title')) ?? '';
            assert.match(fullTitle, /缓存数据/);
            assert.match(fullTitle, /部分额度未知/);
            assert.equal(await badge.getAttribute('aria-label'), fullTitle);

            // Sibling context pill (e.g. 19.4%) must never be clipped or pushed out of the 240px header container.
            const fit1 = await page.evaluate(() => {
              const container = document.querySelector('.mock-thread-plugins')!;
              const cRect = container.getBoundingClientRect();
              const pillRect = document
                .querySelector('[data-testid="sibling-ctx-pill"]')!
                .getBoundingClientRect();
              return {
                containerOverflow: container.scrollWidth > container.clientWidth + 1,
                pillInside: pillRect.right <= cRect.right + 1 && pillRect.width >= 30,
              };
            });
            assert.equal(fit1.containerOverflow, false, `no header overflow (${theme} ${width}px)`);
            assert.equal(
              fit1.pillInside,
              true,
              `sibling 19.4% pill stays intact (${theme} ${width}px)`,
            );

            // Popover retains full freshness + partial coverage notices and refresh control.
            if (width === 390) await badge.tap();
            else await badge.click();
            const popover = page.locator('.pier-quota-popover:popover-open');
            await popover.waitFor();
            assert.match(
              await popover.getByTestId('pier-quota-stale-notice').innerText(),
              /缓存数据/,
            );
            assert.match(
              await popover.getByTestId('pier-quota-partial-notice').innerText(),
              /部分模型或窗口额度暂未知/,
            );
            await page.keyboard.press('Escape');
            assert.equal(await popover.count(), 0);

            // Switch to stale+partial with a long bottleneck window label: capsule stays compact & sibling stays intact.
            await page.evaluate(() => {
              (window as unknown as { changeHeaderCompact(id: string): void }).changeHeaderCompact(
                'stale-matched',
              );
            });
            await page.waitForFunction(() =>
              document
                .querySelector('[data-testid="pier-session-quota-badge"]')
                ?.textContent?.includes('剩62%'),
            );
            const matchedText = (await badge.innerText()).trim();
            assert.equal(matchedText, '原生 · 剩62% · 2h后刷新');
            assert.doesNotMatch(matchedText, /Very Long|陈旧|部分额度未知/);
            const fit2 = await page.evaluate(() => {
              const container = document.querySelector('.mock-thread-plugins')!;
              const cRect = container.getBoundingClientRect();
              const pillRect = document
                .querySelector('[data-testid="sibling-ctx-pill"]')!
                .getBoundingClientRect();
              return {
                containerOverflow: container.scrollWidth > container.clientWidth + 1,
                pillInside: pillRect.right <= cRect.right + 1 && pillRect.width >= 30,
              };
            });
            assert.equal(
              fit2.containerOverflow,
              false,
              `no header overflow on matched (${theme} ${width}px)`,
            );
            assert.equal(
              fit2.pillInside,
              true,
              `sibling 19.4% pill stays intact on matched (${theme} ${width}px)`,
            );

            await page.evaluate(() => {
              (window as unknown as { disposeHeaderCompact(): void }).disposeHeaderCompact();
            });
            assert.deepEqual(errors, []);
          } finally {
            await context.close();
          }
        }
      }

      // Sheet (390px) & Menu (1440px) densities must wrap long badge text without single-line ellipsis clipping.
      for (const [density, width] of [
        ['sheet', 390],
        ['menu', 1440],
      ] as const) {
        const context = await browser.newContext({
          viewport: { width, height: 844 },
          hasTouch: width === 390,
        });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        try {
          await page.setContent(
            `<html style="color-scheme:light"><head><style>${css}
            .mock-density-box { display:flex; flex-direction:column; align-items:stretch; width:200px; border:1px solid #8884; padding:4px; }
            .mock-slot { display:contents; }
            </style></head><body style="margin:12px;background:#fff">
              <div class="mock-density-box" data-pier-header-density="${density}">
                <div class="mock-slot" data-pier-slot="session.header.actions">
                  <div id="header-quota" style="display:contents"></div>
                </div>
              </div>
            </body></html>`,
          );
          await page.addScriptTag({ content: bundle.outputFiles[0].text });
          await page.evaluate(() => {
            (
              window as unknown as {
                mountHeaderCompact(theme: string, sessionId: string): void;
              }
            ).mountHeaderCompact('light', 'long-provider');
          });
          const badge = page.getByTestId('pier-session-quota-badge');
          await badge.waitFor();
          const metrics = await badge.evaluate((button) => {
            const textEl = button.querySelector('.pier-quota-badge-text') as HTMLElement;
            const style = getComputedStyle(textEl);
            const rect = textEl.getBoundingClientRect();
            return {
              whiteSpace: style.whiteSpace,
              textOverflow: style.textOverflow,
              overflowX: style.overflowX,
              clipped: textEl.scrollWidth > textEl.clientWidth + 1,
              height: rect.height,
            };
          });
          assert.equal(metrics.whiteSpace, 'normal', `${density} density must wrap badge text`);
          assert.equal(metrics.textOverflow, 'clip', `${density} density must not ellipsis-clip`);
          assert.equal(
            metrics.clipped,
            false,
            `${density} density must not horizontally clip text`,
          );
          assert.ok(
            metrics.height > 28,
            `${density} density long label must wrap onto multiple lines (got ${metrics.height}px)`,
          );
          await page.evaluate(() => {
            (window as unknown as { disposeHeaderCompact(): void }).disposeHeaderCompact();
          });
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  },
);

test(
  'compact quota card grid: disabled state hides green 100%, 2-column window grid stays <= 230px at 390px, 3-col desktop at 1280px, light & dark',
  { timeout: 90_000 },
  async () => {
    const bundle = await build({
      stdin: { contents: browserSource, resolveDir: root, loader: 'tsx' },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      nodePaths: [resolve(root, 'plugins/usage/node_modules')],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = await readQuotaCss();
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    try {
      for (const theme of ['light', 'dark'] as const) {
        for (const width of [1280, 390] as const) {
          const context = await browser.newContext({
            viewport: { width, height: 844 },
            hasTouch: width === 390,
          });
          const page = await context.newPage();
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          try {
            await page.setContent(
              `<html style="color-scheme:${theme}"><head><style>${css}</style></head>` +
                `<body style="margin:8px;background:${theme === 'dark' ? '#18181b' : '#f6f7f9'}"><div id="overview"></div></body></html>`,
            );
            await page.addScriptTag({ content: bundle.outputFiles[0].text });
            await page.evaluate(
              ({ theme }) => {
                (
                  window as unknown as {
                    mountCompactGrid(theme: string, locale: string): void;
                  }
                ).mountCompactGrid(theme, 'zh');
              },
              { theme },
            );

            const cards = page.getByTestId('pier-quota-card');
            await cards.first().waitFor();
            assert.equal(await cards.count(), 2, 'default compact view caps at 2 primary runtimes');
            await page.getByTestId('quota-more-runtimes').click();
            assert.equal(await cards.count(), 3, 'expanding more runtimes reveals the 3rd card');

            const overflow = await page.evaluate(
              () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
            );
            assert.equal(overflow, 0, `zero horizontal overflow (${theme} ${width}px)`);

            const agyCard = cards.first();
            // Disabled 5h window renders muted 暂不生效 with NO 100% percent, NO 重置时间未知, and NO progressbar.
            const disabledRow = agyCard.locator('li[data-window-id="g-5h"]');
            await disabledRow.waitFor();
            assert.equal(await disabledRow.getAttribute('data-window-state'), 'disabled');
            assert.equal(
              await disabledRow.getAttribute('title'),
              'Gemini Models · Five Hour Limit Remaining',
            );
            assert.equal(
              (await disabledRow.getByTestId('quota-window-disabled').innerText()).trim(),
              '暂不生效',
            );
            assert.equal(await disabledRow.getByTestId('quota-window-percent').count(), 0);
            assert.equal(await disabledRow.getByRole('progressbar').count(), 0);
            const disabledText = await disabledRow.innerText();
            assert.doesNotMatch(disabledText, /100%|重置时间未知/);

            // Exhausted weekly window keeps explicit 0% + 已耗尽 critical indicator.
            const exhaustedRow = agyCard.locator('li[data-window-id="g-week"]');
            assert.equal(
              (await exhaustedRow.getByTestId('quota-window-percent').innerText()).trim(),
              '0%',
            );
            assert.match(await exhaustedRow.innerText(), /已耗尽/);

            // Compact labels render in short form while keeping full original label in title.
            assert.equal(
              (await exhaustedRow.locator('.pier-qw-name').innerText()).trim(),
              'Gemini·周',
            );
            assert.equal(
              (
                await agyCard.locator('li[data-window-id="cg-5h"] .pier-qw-name').innerText()
              ).trim(),
              'Claude/GPT·5h',
            );

            // 2-column window grid inside 4-window card + single-column for 1-window card + 2-column desktop matrix.
            const gridMetrics = await page.evaluate(() => {
              const allCards = [...document.querySelectorAll('[data-testid="pier-quota-card"]')];
              const agyItems = [...allCards[0]!.querySelectorAll('.pier-qw-list > li')];
              const r0 = agyItems[0]!.getBoundingClientRect();
              const r1 = agyItems[1]!.getBoundingClientRect();
              const agyRect = allCards[0]!.getBoundingClientRect();
              const cardRects = allCards.map((c) => c.getBoundingClientRect());
              const claudeList = allCards[2]!.querySelector('.pier-qw-list')!;
              return {
                agyHeight: agyRect.height,
                twoCol: Math.abs(r0.top - r1.top) < 2 && r1.left > r0.right,
                singleColForOne: !claudeList.classList.contains('is-grid'),
                twoColDesktopMatrix:
                  cardRects.length === 3 &&
                  Math.abs(cardRects[0]!.top - cardRects[1]!.top) < 4 &&
                  cardRects[1]!.left > cardRects[0]!.right,
              };
            });
            assert.equal(gridMetrics.twoCol, true, `2-col window grid (${theme} ${width}px)`);
            assert.equal(gridMetrics.singleColForOne, true, '1-window card stays single column');
            if (width === 1280) {
              assert.equal(
                gridMetrics.twoColDesktopMatrix,
                true,
                `2-col card matrix at 1280px (${theme})`,
              );
            }
            if (width === 390) {
              assert.ok(
                gridMetrics.agyHeight <= 230,
                `390px 4-window card height <= 230px (${theme}), got ${gridMetrics.agyHeight}`,
              );
              const clippedLabels = await agyCard.evaluate((card) =>
                [...card.querySelectorAll('.pier-qw-name')]
                  .map((el) => ({
                    text: el.textContent?.trim() ?? '',
                    scrollWidth: el.scrollWidth,
                    clientWidth: el.clientWidth,
                  }))
                  .filter((item) => item.scrollWidth > item.clientWidth + 1),
              );
              assert.deepEqual(
                clippedLabels,
                [],
                `390px 4-window labels must have zero truncation (${theme})`,
              );
            }

            // Diagnostics (QuotaWindowDetails) expands cleanly with full original window label
            // and renders disabled windows without misleading 100% or "上游未提供重置时间".
            const diag = agyCard.getByTestId('quota-card-diagnostics');
            await diag.locator('summary').click();
            const disabledDetailItem = diag.locator(
              '.pier-quota-windows > li[data-window-state="disabled"]',
            );
            await disabledDetailItem.waitFor();
            const disabledDetailText = await disabledDetailItem.innerText();
            assert.match(disabledDetailText, /Gemini Models · Five Hour Limit Remaining/);
            assert.match(disabledDetailText, /暂不生效/);
            assert.match(disabledDetailText, /当前未启用/);
            assert.match(disabledDetailText, /状态:\s*disabled/);
            assert.doesNotMatch(disabledDetailText, /100%|上游未提供重置时间/);
            assert.equal(await disabledDetailItem.getByRole('progressbar').count(), 0);

            await page.evaluate(() => {
              (window as unknown as { disposeCompactGrid(): void }).disposeCompactGrid();
            });
            assert.deepEqual(errors, []);
          } finally {
            await context.close();
          }
        }
      }
    } finally {
      await browser.close();
    }
  },
);
