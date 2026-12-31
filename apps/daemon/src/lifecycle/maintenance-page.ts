import { createHash } from 'node:crypto';

export interface MaintenanceHtmlResponse {
  readonly html: string;
  readonly csp: string;
  readonly retryAfterSec: number;
}

const MAINTENANCE_RECOVERY_SCRIPT = `(function(){
var root=document.documentElement;
try{
  var saved=localStorage.getItem('ai-pier.theme');
  var dark=saved==='dark'||(saved!=='light'&&window.matchMedia&&matchMedia('(prefers-color-scheme:dark)').matches);
  var theme=dark?'dark':'light';
  root.dataset.theme=theme;
  root.style.colorScheme=theme;
}catch(e){root.dataset.theme='light';void e;}
var lang='zh';
try{
  var qLang=new URLSearchParams(location.search).get('lang');
  var sLang=localStorage.getItem('ai-pier.locale');
  var raw=(qLang||sLang||navigator.language||'zh').toLowerCase();
  if(raw.indexOf('en')===0)lang='en';
}catch(e){lang='zh';void e;}
var en=lang==='en';
var titleEl=document.getElementById('m-title');
var subEl=document.getElementById('m-sub');
var statusEl=document.getElementById('m-status');
var diagEl=document.getElementById('m-diag');
var btnEl=document.getElementById('m-retry');
if(en){
  document.title='AI Pier · Upgrading & Restarting';
  if(titleEl)titleEl.textContent='Service upgrading and restarting, recovering automatically…';
  if(subEl)subEl.textContent='The service is completing a controlled restart. You will return automatically once ready.';
  if(btnEl)btnEl.textContent='Retry now';
}
var baseMeta=document.querySelector('meta[name="pier-scope"]');
var metaBase=(baseMeta&&baseMeta.content)||'';
var basePath=metaBase&&metaBase!=='/'?metaBase:'';
if(!basePath){
  var p=location.pathname||'/';
  if(p.slice(-11)==='/index.html')p=p.slice(0,-10);
  else if(p!=='/'&&p.charAt(p.length-1)!=='/')p+='/';
  basePath=p||'/';
}
if(basePath.charAt(basePath.length-1)!=='/')basePath+='/';
var readyzUrl=new URL(basePath+'readyz',location.origin).href;
var fallbackUrl=new URL(basePath+'api/access/password/status',location.origin).href;
var schedule=[500,1000,2000,4000,8000];
var attempt=0;
var inFlight=false;
var manualPending=false;
var timer=null;
var startedAt=Date.now();
var GUARD_KEY='ai-pier.maintenance-reload-guard';
function setStatus(zh,enText){
  if(statusEl)statusEl.textContent=en?enText:zh;
}
function showProlonged(){
  if(!diagEl)return;
  diagEl.hidden=false;
  diagEl.textContent=en
    ?'Recovery is taking longer than usual. Run pier status or pier doctor on the host if this persists.'
    :'恢复时间较长，若持续未恢复请在宿主机执行 pier status 或 pier doctor 查看诊断信息。';
}
function parseRetryAfter(val){
  if(!val)return 0;
  var sec=Number(val);
  if(Number.isFinite(sec)&&sec>0)return Math.min(60000,Math.max(500,Math.round(sec*1000)));
  var dt=Date.parse(val);
  if(Number.isFinite(dt)){
    var delta=dt-Date.now();
    if(delta>0)return Math.min(60000,Math.max(500,delta));
  }
  return 0;
}
function nextDelay(retryAfterMs){
  var base=schedule[Math.min(attempt,schedule.length-1)];
  var jitter=base*(0.8+Math.random()*0.4);
  var hiddenFactor=document.hidden?3:1;
  return Math.max(Math.round(jitter*hiddenFactor),retryAfterMs||0);
}
function canReplaceForGen(gen){
  try{
    var raw=sessionStorage.getItem(GUARD_KEY);
    var now=Date.now();
    var rec=raw?JSON.parse(raw):null;
    if(rec&&rec.gen===gen&&typeof rec.at==='number'&&now-rec.at<15000&&rec.count>=1){
      return false;
    }
    sessionStorage.setItem(GUARD_KEY,JSON.stringify({gen:gen,at:now,count:1}));
    return true;
  }catch(_e){
    return true;
  }
}
function clearReloadGuard(){
  try{
    sessionStorage.removeItem(GUARD_KEY);
  }catch(_e){
    void _e;
  }
}
function safeRecover(gen,manual){
  try{
    var target=new URL(location.href);
    if((target.protocol!=='http:'&&target.protocol!=='https:')||target.origin!==location.origin){
      return;
    }
    if(manual){
      clearReloadGuard();
    }else if(!canReplaceForGen(gen||'ready')){
      setStatus('服务已恢复但页面仍处于维护态，请点击手动重试。','Service is ready; click retry to reopen.');
      showProlonged();
      return;
    }
    setStatus('服务已恢复，正在返回工作台…','Service ready, returning to workspace…');
    location.replace(target.href);
  }catch(_e){
    location.reload();
  }
}
async function probeOnce(manual){
  if(manual)manualPending=true;
  if(inFlight)return;
  inFlight=true;
  var isManual=Boolean(manual||manualPending);
  manualPending=false;
  if(timer){clearTimeout(timer);timer=null;}
  var retryAfterMs=0;
  setStatus('正在检查服务就绪状态…','Checking service readiness…');
  try{
    var res=await fetch(readyzUrl,{
      method:'GET',
      cache:'no-store',
      credentials:'same-origin',
      redirect:'error',
      headers:{Accept:'application/json'}
    });
    retryAfterMs=parseRetryAfter(res.headers.get('retry-after'));
    var maint=res.headers.get('x-pier-maintenance')==='1';
    var ctype=(res.headers.get('content-type')||'').toLowerCase();
    if(res.status===200&&!maint&&ctype.indexOf('application/json')>=0){
      var data=await res.json();
      if(data&&data.ok===true&&data.status==='ready'){
        var gen=res.headers.get('x-pier-instance-id')||res.headers.get('x-pier-web-build')||'ready';
        safeRecover(gen,isManual||manualPending);
        return;
      }
    }
    if(res.status===404){
      var fb=await fetch(fallbackUrl,{
        method:'GET',
        cache:'no-store',
        credentials:'same-origin',
        redirect:'error',
        headers:{Accept:'application/json'}
      });
      var fbType=(fb.headers.get('content-type')||'').toLowerCase();
      if(fb.status===200&&fbType.indexOf('application/json')>=0){
        var fbData=await fb.json();
        if(fbData&&typeof fbData.enabled==='boolean'){
          safeRecover('legacy-ready',isManual||manualPending);
          return;
        }
      }
    }
  }catch(err){
    root.dataset.lastProbeError=(err&&err.name)||'network';
  }
  finally{
    inFlight=false;
  }
  if(manualPending){
    attempt=0;
    probeOnce(true);
    return;
  }
  attempt+=1;
  if(attempt>=8||Date.now()-startedAt>=45000)showProlonged();
  var waitMs=nextDelay(retryAfterMs);
  var waitSec=Math.max(1,Math.round(waitMs/1000));
  setStatus('服务升级重启中，将在 '+waitSec+' 秒后自动重试…','Restarting, retrying automatically in '+waitSec+'s…');
  timer=setTimeout(function(){probeOnce(false);},waitMs);
}
if(btnEl)btnEl.addEventListener('click',function(){attempt=0;probeOnce(true);});
window.addEventListener('online',function(){if(!inFlight)probeOnce(false);});
document.addEventListener('visibilitychange',function(){if(!document.hidden&&!inFlight)probeOnce(false);});
timer=setTimeout(function(){probeOnce(false);},schedule[0]);
})();`;

const SCRIPT_HASH = createHash('sha256')
  .update(MAINTENANCE_RECOVERY_SCRIPT, 'utf8')
  .digest('base64');

const MAINTENANCE_CSP = `default-src 'none'; script-src 'sha256-${SCRIPT_HASH}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`;

function escapeMetaContent(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9/_-]/g, '');
}

/**
 * Render the minimal, zero-external-dependency, strict-CSP static maintenance HTML
 * returned directly by the daemon during draining for app-shell GET navigations.
 */
export function buildDaemonMaintenanceHtml(options?: {
  basePath?: string;
  retryAfterSec?: number;
}): MaintenanceHtmlResponse {
  const rawBase = options?.basePath?.trim() || '/';
  const normalizedBase = rawBase.startsWith('/') ? rawBase : '/' + rawBase;
  const scope = escapeMetaContent(
    normalizedBase.endsWith('/') ? normalizedBase : normalizedBase + '/',
  );
  const retryAfterSec = Math.max(1, Math.min(60, Math.trunc(options?.retryAfterSec ?? 2)));

  const html = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="color-scheme" content="light dark" />
<meta name="referrer" content="no-referrer" />
<meta name="pier-scope" content="${scope}" />
<title>AI Pier · 服务升级重启中</title>
<style>
:root,[data-theme="light"]{--bg:#ffffff;--card:#f7f7f8;--fg:#111827;--muted:#6b7280;--border:rgba(17,24,39,.1);--accent:#2563eb;--accent-fg:#ffffff}
[data-theme="dark"]{--bg:#14171e;--card:#1c212c;--fg:#f3f4f6;--muted:#9ca3af;--border:rgba(255,255,255,.12);--accent:#3b82f6;--accent-fg:#ffffff}
*{box-sizing:border-box}
html,body{margin:0;min-height:100dvh;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
body{display:flex;align-items:center;justify-content:center;padding:20px}
.card{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:24px;display:flex;flex-direction:column;gap:14px;overflow-wrap:anywhere}
.head{display:flex;align-items:center;gap:12px}
.spin{width:20px;height:20px;flex:0 0 20px;border-radius:50%;border:2.5px solid var(--border);border-top-color:var(--accent);animation:p-spin .9s linear infinite}
@keyframes p-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.spin{animation:none}}
h1{margin:0;font-size:17px;line-height:1.4;font-weight:600}
p{margin:0;font-size:14px;line-height:1.55;color:var(--muted)}
.status{font-size:13px;color:var(--fg)}
.diag{font-size:12px;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--bg);color:var(--muted)}
.actions{display:flex;gap:10px;padding-top:4px}
button{appearance:none;border:0;border-radius:10px;padding:9px 14px;font-size:14px;font-weight:500;cursor:pointer;background:var(--accent);color:var(--accent-fg)}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
</style>
</head>
<body>
<main class="card" role="status" aria-live="polite" data-testid="pier-maintenance-page" data-maintenance-source="daemon">
  <div class="head">
    <span class="spin" aria-hidden="true"></span>
    <h1 id="m-title">服务升级重启中，自动恢复…</h1>
  </div>
  <p id="m-sub">服务正在完成平滑重启，恢复后将自动返回工作台，无需手动刷新。</p>
  <p class="status" id="m-status" data-testid="pier-maintenance-status">正在检查服务就绪状态…</p>
  <p class="diag" id="m-diag" data-testid="pier-maintenance-diag" hidden></p>
  <div class="actions">
    <button type="button" id="m-retry" data-testid="pier-maintenance-retry">立即重试</button>
  </div>
</main>
<script>${MAINTENANCE_RECOVERY_SCRIPT}</script>
</body>
</html>`;

  return {
    html,
    csp: MAINTENANCE_CSP,
    retryAfterSec,
  };
}
