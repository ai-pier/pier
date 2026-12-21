// AI Pier PWA Service Worker: push notifications, notification click routing,
// and strict allowlist Cache-First storage for hashed immutable static build assets only.
// Never caches /api/*, /healthz, /readyz, /icons/*, HTML navigations, sw.js,
// manifest.webmanifest, cross-origin requests, or requests carrying Authorization headers.

const CACHE_PREFIX = 'pier-static-';
const CACHE_NAME = 'pier-static-dev';
const HASHED_ASSET_PATTERN = /^assets\/[a-zA-Z0-9._-]+-[A-Za-z0-9]{8,}\.(?:js|css|woff2?|svg|png)$/;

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

self.addEventListener('fetch', (event) => {
  const request = event && event.request;
  if (!isCacheableStaticAssetRequest(request, self.registration.scope)) return;
  event.respondWith(
    (async () => {
      const cacheStorage = typeof caches !== 'undefined' ? caches : self.caches;
      const fetchFn = typeof fetch === 'function' ? fetch : self.fetch;
      let cache = null;
      if (cacheStorage && typeof cacheStorage.open === 'function') {
        try {
          cache = await cacheStorage.open(CACHE_NAME);
          const cached = await cache.match(request);
          if (cached) return cached;
        } catch {
          cache = null;
        }
      }
      const response = await fetchFn(request);
      if (cache && isCacheableStaticResponse(response, request)) {
        const write = Promise.resolve()
          .then(() => cache.put(request, response.clone()))
          .catch(() => {});
        if (typeof event.waitUntil === 'function') {
          event.waitUntil(write);
        } else {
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
