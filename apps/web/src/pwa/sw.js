// AI Pier thin PWA Service Worker: push notifications and notification click routing only.
// Deliberately omits any fetch listener so API/business/static assets are never cached here.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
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
