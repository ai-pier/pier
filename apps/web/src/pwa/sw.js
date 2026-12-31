// AI Pier PWA Service Worker: push notifications, notification click routing,
// strict allowlist Cache-First storage for hashed immutable static build assets,
// and Network-First app-shell navigation maintenance fallback (never caches HTML/API/private data).
// Never caches /api/*, /healthz, /readyz, /icons/*, HTML navigations, sw.js,
// manifest.webmanifest, cross-origin requests, or requests carrying Authorization headers.

const CACHE_PREFIX = 'pier-static-';
const CACHE_NAME = 'pier-static-dev';
const MAINTENANCE_SCRIPT_SHA256 = 'dev';
const HASHED_ASSET_PATTERN = /^assets\/[a-zA-Z0-9._-]+-[A-Za-z0-9]{8,}\.(?:js|css|woff2?|svg|png)$/;
const EXCLUDED_NAV_QUERY_KEYS = ['share', 'invite', 'token', 'download', 'pair', 'ca-ticket'];
// Tracks in-flight Cache Storage writes keyed by request URL so an immediate follow-up
// request awaits the committing put() instead of observing a read-after-write cache miss.
const pendingStaticWrites = new Map();

// prettier-ignore
const MAINTENANCE_INLINE_SCRIPT = "(function(){var r=document.documentElement;try{var s=localStorage.getItem('ai-pier.theme'),d=s==='dark'||(s!=='light'&&window.matchMedia&&matchMedia('(prefers-color-scheme:dark)').matches),t=d?'dark':'light';r.dataset.theme=t;r.style.colorScheme=t;}catch(e){r.dataset.theme='light';void e;}var lang='zh';try{var q=new URLSearchParams(location.search).get('lang'),sl=localStorage.getItem('ai-pier.locale'),raw=(q||sl||navigator.language||'zh').toLowerCase();if(raw.indexOf('en')===0)lang='en';}catch(e){lang='zh';void e;}var en=lang==='en',tEl=document.getElementById('m-title'),sEl=document.getElementById('m-sub'),stEl=document.getElementById('m-status'),dEl=document.getElementById('m-diag'),bEl=document.getElementById('m-retry');if(en){document.title='AI Pier · Upgrading & Restarting';if(tEl)tEl.textContent='Service upgrading and restarting, recovering automatically…';if(sEl)sEl.textContent='The service is completing a controlled restart. You will return automatically once ready.';if(bEl)bEl.textContent='Retry now';}var bm=document.querySelector('meta[name=\"pier-scope\"]'),mb=(bm&&bm.content)||'',bp=mb&&mb!=='/'?mb:'';if(!bp){var p=location.pathname||'/';if(p.slice(-11)==='/index.html')p=p.slice(0,-10);else if(p!=='/'&&p.charAt(p.length-1)!=='/')p+='/';bp=p||'/';}if(bp.charAt(bp.length-1)!=='/')bp+='/';var rUrl=new URL(bp+'readyz',location.origin).href,fUrl=new URL(bp+'api/access/password/status',location.origin).href,sched=[500,1000,2000,4000,8000],att=0,busy=false,mp=false,tm=null,t0=Date.now(),GK='ai-pier.maintenance-reload-guard';function msg(z,e){if(stEl)stEl.textContent=en?e:z;}function prolonged(){if(!dEl)return;dEl.hidden=false;dEl.textContent=en?'Recovery is taking longer than usual. Run pier status or pier doctor on the host if this persists.':'恢复时间较长，若持续未恢复请在宿主机执行 pier status 或 pier doctor 查看诊断信息。';}function parseRA(v){if(!v)return 0;var sec=Number(v);if(Number.isFinite(sec)&&sec>0)return Math.min(60000,Math.max(500,Math.round(sec*1000)));var dt=Date.parse(v);if(Number.isFinite(dt)){var dl=dt-Date.now();if(dl>0)return Math.min(60000,Math.max(500,dl));}return 0;}function delayMs(ra){var base=sched[Math.min(att,sched.length-1)],j=base*(0.8+Math.random()*0.4),hf=document.hidden?3:1;return Math.max(Math.round(j*hf),ra||0);}function allowOnce(g){try{var raw=sessionStorage.getItem(GK),now=Date.now(),rec=raw?JSON.parse(raw):null;if(rec&&rec.gen===g&&typeof rec.at==='number'&&now-rec.at<15000&&rec.count>=1)return false;sessionStorage.setItem(GK,JSON.stringify({gen:g,at:now,count:1}));return true;}catch(e){void e;return true;}}function clearGuard(){try{sessionStorage.removeItem(GK);}catch(e){void e;}}function recover(g,m){try{var u=new URL(location.href);if((u.protocol!=='http:'&&u.protocol!=='https:')||u.origin!==location.origin)return;if(m){clearGuard();}else if(!allowOnce(g||'ready')){msg('服务已恢复但页面仍处于维护态，请点击手动重试。','Service is ready; click retry to reopen.');prolonged();return;}msg('服务已恢复，正在返回工作台…','Service ready, returning to workspace…');location.replace(u.href);}catch(e){void e;location.reload();}}async function probe(m){if(m)mp=true;if(busy)return;busy=true;var isM=Boolean(m||mp);mp=false;if(tm){clearTimeout(tm);tm=null;}var ra=0;msg('正在检查服务就绪状态…','Checking service readiness…');try{var res=await fetch(rUrl,{method:'GET',cache:'no-store',credentials:'same-origin',redirect:'error',headers:{Accept:'application/json'}});ra=parseRA(res.headers.get('retry-after'));var maint=res.headers.get('x-pier-maintenance')==='1',ct=(res.headers.get('content-type')||'').toLowerCase();if(res.status===200&&!maint&&ct.indexOf('application/json')>=0){var data=await res.json();if(data&&data.ok===true&&data.status==='ready'){recover(res.headers.get('x-pier-instance-id')||res.headers.get('x-pier-web-build')||'ready',isM||mp);return;}}if(res.status===404){var fb=await fetch(fUrl,{method:'GET',cache:'no-store',credentials:'same-origin',redirect:'error',headers:{Accept:'application/json'}});var ft=(fb.headers.get('content-type')||'').toLowerCase();if(fb.status===200&&ft.indexOf('application/json')>=0){var fd=await fb.json();if(fd&&typeof fd.enabled==='boolean'){recover('legacy-ready',isM||mp);return;}}}}catch(err){r.dataset.lastProbeError=(err&&err.name)||'network';}finally{busy=false;}if(mp){att=0;probe(true);return;}att+=1;if(att>=8||Date.now()-t0>=45000)prolonged();var w=delayMs(ra),ws=Math.max(1,Math.round(w/1000));msg('服务升级重启中，将在 '+ws+' 秒后自动重试…','Restarting, retrying automatically in '+ws+'s…');tm=setTimeout(function(){probe(false);},w);}if(bEl)bEl.addEventListener('click',function(){att=0;probe(true);});window.addEventListener('online',function(){if(!busy)probe(false);});document.addEventListener('visibilitychange',function(){if(!document.hidden&&!busy)probe(false);});tm=setTimeout(function(){probe(false);},sched[0]);})();";

function isSecureScopeUrl(scopeUrl) {
  if (scopeUrl.protocol === 'https:') return true;
  if (scopeUrl.protocol !== 'http:') return false;
  const host = scopeUrl.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

function isAppShellNavigationRequest(request, scopeHref) {
  if (!request || request.method !== 'GET') return false;
  if (request.mode !== 'navigate') return false;
  if (hasAuthorizationHeader(request)) return false;
  let requestUrl;
  let scopeUrl;
  try {
    requestUrl = new URL(request.url);
    scopeUrl = new URL(scopeHref);
  } catch {
    return false;
  }
  if (!isSecureScopeUrl(scopeUrl)) return false;
  if (requestUrl.origin !== scopeUrl.origin) return false;
  const scopePath = scopeUrl.pathname.endsWith('/') ? scopeUrl.pathname : scopeUrl.pathname + '/';
  const trimmedScope = scopePath.length > 1 ? scopePath.slice(0, -1) : scopePath;
  const matchesShellPath =
    requestUrl.pathname === scopePath ||
    requestUrl.pathname === scopePath + 'index.html' ||
    requestUrl.pathname === trimmedScope;
  if (!matchesShellPath) return false;
  for (const key of EXCLUDED_NAV_QUERY_KEYS) {
    if (requestUrl.searchParams.has(key)) return false;
  }
  if (requestUrl.hash) {
    if (requestUrl.hash.startsWith('#/pair')) return false;
    const hashParams = new URLSearchParams(requestUrl.hash.slice(1));
    if (hashParams.has('share') || hashParams.has('invite')) return false;
  }
  return true;
}

function isExplicitMaintenanceResponse(response) {
  if (!response || response.status !== 503) return false;
  if (!response.headers || typeof response.headers.get !== 'function') return false;
  return (
    response.headers.get('x-pier-maintenance') === '1' ||
    response.headers.get('x-pier-lifecycle-state') === 'draining'
  );
}

function sanitizeScopePath(scopeHref) {
  try {
    const pathname = new URL(scopeHref).pathname || '/';
    const normalized = pathname.endsWith('/') ? pathname : pathname + '/';
    return normalized.replace(/[^a-zA-Z0-9/_-]/g, '') || '/';
  } catch {
    return '/';
  }
}

function buildMaintenanceFallbackResponse(scopeHref, retryAfterHeader) {
  const scope = sanitizeScopePath(scopeHref);
  const retryAfter =
    typeof retryAfterHeader === 'string' && /^\d{1,3}$/.test(retryAfterHeader.trim())
      ? retryAfterHeader.trim()
      : '2';
  const scriptSrc =
    MAINTENANCE_SCRIPT_SHA256 && MAINTENANCE_SCRIPT_SHA256 !== 'dev'
      ? "'sha256-" + MAINTENANCE_SCRIPT_SHA256 + "'"
      : "'unsafe-inline'";
  const csp =
    "default-src 'none'; script-src " +
    scriptSrc +
    "; style-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
  const html =
    '<!doctype html><html lang="zh-CN" data-theme="light"><head>' +
    '<meta charset="utf-8"/>' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"/>' +
    '<meta name="color-scheme" content="light dark"/>' +
    '<meta name="referrer" content="no-referrer"/>' +
    '<meta name="pier-scope" content="' +
    scope +
    '"/>' +
    '<title>AI Pier · 服务升级重启中</title>' +
    '<style>' +
    ':root,[data-theme="light"]{--bg:#ffffff;--card:#f7f7f8;--fg:#111827;--muted:#6b7280;--border:rgba(17,24,39,.1);--accent:#2563eb;--accent-fg:#ffffff}' +
    '[data-theme="dark"]{--bg:#14171e;--card:#1c212c;--fg:#f3f4f6;--muted:#9ca3af;--border:rgba(255,255,255,.12);--accent:#3b82f6;--accent-fg:#ffffff}' +
    '*{box-sizing:border-box}html,body{margin:0;min-height:100dvh;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}' +
    'body{display:flex;align-items:center;justify-content:center;padding:20px}' +
    '.card{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:24px;display:flex;flex-direction:column;gap:14px;overflow-wrap:anywhere}' +
    '.head{display:flex;align-items:center;gap:12px}' +
    '.spin{width:20px;height:20px;flex:0 0 20px;border-radius:50%;border:2.5px solid var(--border);border-top-color:var(--accent);animation:p-spin .9s linear infinite}' +
    '@keyframes p-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.spin{animation:none}}' +
    'h1{margin:0;font-size:17px;line-height:1.4;font-weight:600}p{margin:0;font-size:14px;line-height:1.55;color:var(--muted)}' +
    '.status{font-size:13px;color:var(--fg)}.diag{font-size:12px;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--bg);color:var(--muted)}' +
    '.actions{display:flex;gap:10px;padding-top:4px}button{appearance:none;border:0;border-radius:10px;padding:9px 14px;font-size:14px;font-weight:500;cursor:pointer;background:var(--accent);color:var(--accent-fg)}' +
    'button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}' +
    '</style></head><body>' +
    '<main class="card" role="status" aria-live="polite" data-testid="pier-maintenance-page" data-maintenance-source="service-worker">' +
    '<div class="head"><span class="spin" aria-hidden="true"></span><h1 id="m-title">服务升级重启中，自动恢复…</h1></div>' +
    '<p id="m-sub">服务正在完成平滑重启，恢复后将自动返回工作台，无需手动刷新。</p>' +
    '<p class="status" id="m-status" data-testid="pier-maintenance-status">正在检查服务就绪状态…</p>' +
    '<p class="diag" id="m-diag" data-testid="pier-maintenance-diag" hidden></p>' +
    '<div class="actions"><button type="button" id="m-retry" data-testid="pier-maintenance-retry">立即重试</button></div>' +
    '</main><script>' +
    MAINTENANCE_INLINE_SCRIPT +
    '</script></body></html>';
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'Retry-After': retryAfter,
    'X-Pier-Maintenance': '1',
    'X-Pier-Maintenance-Source': 'service-worker',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': csp,
  };
  if (typeof Response === 'function') {
    return new Response(html, { status: 503, statusText: 'Service Unavailable', headers });
  }
  return {
    ok: false,
    status: 503,
    statusText: 'Service Unavailable',
    type: 'basic',
    url: scopeHref,
    redirected: false,
    body: html,
    headers: new Headers(headers),
    async text() {
      return html;
    },
  };
}

function hasAuthorizationHeader(request) {
  const headers = request && request.headers;
  if (!headers) return false;
  if (typeof headers.has === 'function') {
    return headers.has('authorization') || headers.has('Authorization');
  }
  if (typeof headers.get === 'function') {
    return Boolean(headers.get('authorization') || headers.get('Authorization'));
  }
  if (typeof headers === 'object') {
    return Object.keys(headers).some(
      (key) => key.toLowerCase() === 'authorization' && Boolean(headers[key]),
    );
  }
  return false;
}

function isCacheableStaticAssetRequest(request, scopeHref) {
  if (!request || request.method !== 'GET') return false;
  if (request.mode === 'navigate') return false;
  if (hasAuthorizationHeader(request)) return false;
  let requestUrl;
  let scopeUrl;
  try {
    requestUrl = new URL(request.url);
    scopeUrl = new URL(scopeHref);
  } catch {
    return false;
  }
  if (requestUrl.origin !== scopeUrl.origin) return false;
  if (requestUrl.search) return false;
  const scopePath = scopeUrl.pathname.endsWith('/') ? scopeUrl.pathname : scopeUrl.pathname + '/';
  if (!requestUrl.pathname.startsWith(scopePath)) return false;
  const relPath = requestUrl.pathname.slice(scopePath.length);
  if (!relPath || relPath.includes('%')) return false;
  return HASHED_ASSET_PATTERN.test(relPath);
}

function hasExpectedAssetContentType(requestUrl, contentType) {
  const mime = String(contentType || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  if (!mime) return false;
  let pathname;
  try {
    pathname = new URL(requestUrl).pathname.toLowerCase();
  } catch {
    return false;
  }
  if (pathname.endsWith('.js')) return mime.includes('javascript');
  if (pathname.endsWith('.css')) return mime === 'text/css';
  if (pathname.endsWith('.svg')) return mime === 'image/svg+xml';
  if (pathname.endsWith('.png')) return mime === 'image/png';
  if (pathname.endsWith('.woff2')) {
    return mime === 'font/woff2' || mime === 'application/font-woff2';
  }
  if (pathname.endsWith('.woff')) {
    return mime === 'font/woff' || mime === 'application/font-woff';
  }
  return false;
}

function isCacheableStaticResponse(response, request) {
  if (!response || !request) return false;
  if (!response.ok || response.status !== 200 || response.type !== 'basic') {
    return false;
  }
  if (response.redirected === true) return false;
  if (typeof response.url !== 'string' || response.url !== request.url) {
    return false;
  }
  const cacheControl =
    response.headers && typeof response.headers.get === 'function'
      ? response.headers.get('cache-control') || ''
      : '';
  if (/\b(?:no-store|private|no-cache)\b/i.test(cacheControl)) return false;
  const contentType =
    response.headers && typeof response.headers.get === 'function'
      ? response.headers.get('content-type') || ''
      : '';
  return hasExpectedAssetContentType(request.url, contentType);
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const cacheStorage = typeof caches !== 'undefined' ? caches : self.caches;
      if (cacheStorage && typeof cacheStorage.keys === 'function') {
        try {
          const keys = await cacheStorage.keys();
          await Promise.all(
            keys
              .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
              .map((key) => cacheStorage.delete(key)),
          );
        } catch {
          /* ignore cache cleanup failure in restricted browsing modes */
        }
      }
      await self.clients.claim();
    })(),
  );
});

async function waitForPendingStaticWrite(cacheKey) {
  let pending = pendingStaticWrites.get(cacheKey);
  while (pending) {
    await pending;
    const next = pendingStaticWrites.get(cacheKey);
    pending = next && next !== pending ? next : undefined;
  }
}

/**
 * Clone `response` synchronously before returning it to the page and start
 * `cache.put()` immediately while registering a per-URL write barrier so
 * back-to-back requests never observe a read-after-write cache miss.
 */
function scheduleStaticCacheWrite(cache, request, response, event) {
  let responseForCache;
  try {
    responseForCache = response.clone();
  } catch (error) {
    void error;
    return null;
  }
  const cacheKey = request.url;
  let putPromise;
  try {
    putPromise = Promise.resolve(cache.put(request, responseForCache));
  } catch (error) {
    void error;
    return null;
  }
  const write = putPromise
    .catch((error) => {
      // Cache writes may fail under quota limits or restricted browsing modes; keep fetch live.
      void error;
    })
    .finally(() => {
      if (pendingStaticWrites.get(cacheKey) === write) {
        pendingStaticWrites.delete(cacheKey);
      }
    });
  pendingStaticWrites.set(cacheKey, write);
  if (typeof event.waitUntil === 'function') {
    event.waitUntil(write);
  }
  return write;
}

self.addEventListener('fetch', (event) => {
  const request = event && event.request;
  const scopeHref = self.registration.scope;
  const fetchFn = typeof fetch === 'function' ? fetch : self.fetch;

  if (isAppShellNavigationRequest(request, scopeHref)) {
    event.respondWith(
      (async () => {
        try {
          const response = await fetchFn(request);
          if (isExplicitMaintenanceResponse(response)) {
            const retryAfter = response.headers.get('retry-after');
            return buildMaintenanceFallbackResponse(scopeHref, retryAfter);
          }
          return response;
        } catch (error) {
          void error;
          return buildMaintenanceFallbackResponse(scopeHref, '2');
        }
      })(),
    );
    return;
  }

  if (!isCacheableStaticAssetRequest(request, scopeHref)) return;
  event.respondWith(
    (async () => {
      const cacheStorage = typeof caches !== 'undefined' ? caches : self.caches;
      const cacheKey = request.url;
      let cache = null;
      if (cacheStorage && typeof cacheStorage.open === 'function') {
        try {
          cache = await cacheStorage.open(CACHE_NAME);
          await waitForPendingStaticWrite(cacheKey);
          const cached = await cache.match(request);
          if (cached) return cached;
        } catch (error) {
          void error;
          cache = null;
        }
      }
      const response = await fetchFn(request);
      if (cache && isCacheableStaticResponse(response, request)) {
        const write = scheduleStaticCacheWrite(cache, request, response, event);
        if (write && typeof event.waitUntil !== 'function') {
          await write;
        }
      }
      return response;
    })(),
  );
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json() || {};
    } catch {
      payload = {};
    }
  }
  const title =
    typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'AI Pier';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const sessionId =
    typeof payload.sessionId === 'string' && payload.sessionId.trim()
      ? payload.sessionId.trim()
      : '';
  const tag =
    typeof payload.tag === 'string' && payload.tag.trim()
      ? payload.tag.trim()
      : sessionId
        ? 'pier-session-' + sessionId
        : undefined;
  const icon = new URL('icons/icon-192.png', self.registration.scope).href;
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon,
      ...(tag ? { tag } : {}),
      data: { sessionId },
    }),
  );
});

function isMainConsoleClient(client, baseUrl) {
  if (!client || !client.url) return false;
  if ('frameType' in client && client.frameType && client.frameType !== 'top-level') return false;
  let clientUrl;
  try {
    clientUrl = new URL(client.url);
  } catch {
    return false;
  }
  if (clientUrl.origin !== baseUrl.origin) return false;
  const hashParams = new URLSearchParams(clientUrl.hash.slice(1));
  if (hashParams.get('share')) return false;
  const basePath = baseUrl.pathname.endsWith('/') ? baseUrl.pathname : baseUrl.pathname + '/';
  const trimmedBase = basePath.length > 1 ? basePath.slice(0, -1) : basePath;
  return (
    clientUrl.pathname === basePath ||
    clientUrl.pathname === basePath + 'index.html' ||
    clientUrl.pathname === trimmedBase
  );
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data;
  const sessionId =
    data && typeof data.sessionId === 'string' && data.sessionId.trim()
      ? data.sessionId.trim()
      : '';
  const baseUrl = new URL(self.registration.scope);
  const targetUrl = sessionId
    ? new URL('#session=' + encodeURIComponent(sessionId), baseUrl).href
    : baseUrl.href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
      for (const client of clients) {
        if (!isMainConsoleClient(client, baseUrl)) continue;
        if (sessionId) {
          try {
            client.postMessage({ type: 'pier:open-session', sessionId });
          } catch {
            /* ignore postMessage failure */
          }
          if ('navigate' in client && typeof client.navigate === 'function') {
            try {
              await client.navigate(targetUrl);
            } catch {
              /* ignore navigate restriction */
            }
          }
        }
        if ('focus' in client && typeof client.focus === 'function') {
          return client.focus();
        }
        return undefined;
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
