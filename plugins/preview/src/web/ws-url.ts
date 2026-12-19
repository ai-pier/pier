/**
 * Resolve the preview WebSocket URL from the plugin module's own URL.
 *
 * The server reports `wsPath` as an absolute path (`/api/plugins/preview/ws`),
 * but the Hub may be mounted under a reverse-proxy subpath (e.g. `/pier`) and
 * the plugin bundle may be loaded from the Hub origin while the page itself is
 * embedded on another origin. Building from `window.location.host` drops the
 * subpath and targets the wrong origin. `import.meta.url` carries both the
 * Hub origin and the deployment prefix, so derive the WS base from it.
 */
export function resolvePreviewWsUrl(wsPath: string, ticket: string, moduleUrl: string): string {
  const path = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  try {
    const module = new URL(moduleUrl);
    const apiMarker = '/api/plugins/';
    const markerIndex = module.pathname.indexOf(apiMarker);
    // Everything before `/api/plugins/` is the proxy/base-path prefix.
    const prefix = markerIndex >= 0 ? module.pathname.slice(0, markerIndex) : '';
    const url = new URL(`${module.origin}${prefix}${path}`);
    url.protocol = module.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = `ticket=${encodeURIComponent(ticket)}`;
    return url.href;
  } catch {
    if (typeof window !== 'undefined') {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${window.location.host}${path}?ticket=${encodeURIComponent(ticket)}`;
    }
    return `ws://127.0.0.1${path}?ticket=${encodeURIComponent(ticket)}`;
  }
}
