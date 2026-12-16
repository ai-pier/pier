export type PreviewViewportMode = 'desktop' | 'mobile';
export type PreviewRenderMode = 'headless' | 'sandbox';
export type PreviewRequestedMode = 'auto' | PreviewRenderMode;

export const previewViewportPresets: Record<
  PreviewViewportMode,
  { width: number; height: number; isMobile: boolean; hasTouch: boolean }
> = {
  desktop: { width: 1280, height: 800, isMobile: false, hasTouch: false },
  mobile: { width: 390, height: 844, isMobile: true, hasTouch: true },
};

export const previewLimits = {
  minPort: 1024,
  maxPort: 65535,
  maxSessions: 8,
  maxConsoleEntries: 50,
  maxSandboxBytes: 2 * 1024 * 1024,
  maxProxyBytes: 2 * 1024 * 1024,
  maxProxyRequestBytes: 1024 * 1024,
  maxTypeChars: 2000,
  navigationTimeoutMs: 15_000,
  sandboxTimeoutMs: 10_000,
  proxyTimeoutMs: 10_000,
  sessionIdleTtlMs: 30 * 60 * 1000,
  maxRedirects: 3,
  streamChunkBytes: 64 * 1024,
} as const;

export interface PreviewDeviceSummary {
  id: string;
  name: string;
  role: 'hub' | 'node';
  local: boolean;
  online: boolean;
  platform?: string;
  previewSupported: boolean;
  streamsSupported: boolean;
  activeSessions: number;
}

export interface PreviewDevicesResponse {
  localDeviceId: string;
  devices: PreviewDeviceSummary[];
}

export interface PreviewTarget {
  host: '127.0.0.1' | 'localhost' | '[::1]';
  port: number;
  protocol: 'http' | 'https';
  url: string;
  label: string;
  httpStatus?: number;
  deviceId?: string;
}

export interface PreviewConsoleEntry {
  level: 'error' | 'warning' | 'blocked';
  text: string;
  at: string;
}

export interface PreviewSandboxPayload {
  html: string;
  status: number;
  contentType: string;
  truncated: boolean;
  reason?: string;
}

export interface PreviewSessionSummary {
  id: string;
  deviceId?: string;
  deviceName?: string;
  local?: boolean;
  mode: PreviewRenderMode;
  url: string;
  title: string;
  viewport: PreviewViewportMode;
  width: number;
  height: number;
  canGoBack: boolean;
  canGoForward: boolean;
  consoleErrorCount: number;
  consoleErrors: PreviewConsoleEntry[];
  blockedRequests: number;
  revision: number;
  fallbackReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PreviewTargetsResponse {
  deviceId?: string;
  deviceName?: string;
  local?: boolean;
  mode: PreviewRenderMode;
  headlessAvailable: boolean;
  headlessReason?: string;
  excludedPorts: number[];
  targets: PreviewTarget[];
  sessions: PreviewSessionSummary[];
  devices?: PreviewDeviceSummary[];
}

export interface CreatePreviewSessionInput {
  deviceId?: string;
  url?: string;
  host?: string;
  port?: number;
  path?: string;
  viewport?: PreviewViewportMode;
  mode?: PreviewRequestedMode;
}

export interface PreviewProxyHttpInput {
  deviceId?: string;
  url?: string;
  host?: string;
  port?: number;
  path?: string;
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
  headers?: Record<string, string>;
  bodyBase64?: string;
  maxBytes?: number;
  overflowMode?: 'error' | 'truncate';
}

export interface PreviewProxyHttpResponse {
  deviceId?: string;
  deviceName?: string;
  status: number;
  statusText: string;
  finalUrl: string;
  contentType: string;
  headers: Record<string, string>;
  bodyBase64: string;
  byteLength: number;
  truncated: boolean;
}

export interface PreviewStreamTicketResponse {
  ticket: string;
  expiresAt: string;
  ttlMs: number;
  wsPath: string;
  sessionId: string;
  deviceId: string;
}

export interface PreviewElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
  nx: number;
  ny: number;
  nw: number;
  nh: number;
}

export interface PreviewPickedElement {
  found: boolean;
  tag?: string;
  id?: string;
  classes?: string[];
  selector?: string;
  text?: string;
  role?: string;
  ariaLabel?: string;
  href?: string;
  name?: string;
  testId?: string;
  rect?: PreviewElementRect;
  viewportWidth: number;
  viewportHeight: number;
  url: string;
  title: string;
  deviceId?: string;
  deviceName?: string;
  unsupportedReason?: string;
}

export interface PreviewFrameResponse {
  sessionId: string;
  deviceId?: string;
  deviceName?: string;
  local?: boolean;
  mode: PreviewRenderMode;
  url: string;
  title: string;
  viewport: PreviewViewportMode;
  width: number;
  height: number;
  canGoBack: boolean;
  canGoForward: boolean;
  consoleErrorCount: number;
  consoleErrors: PreviewConsoleEntry[];
  blockedRequests: number;
  revision: number;
  capturedAt: string;
  mimeType?: 'image/jpeg' | 'image/png';
  imageDataUrl?: string;
  fallbackReason?: string;
  sandbox?: PreviewSandboxPayload;
}

export type PreviewInteractInput =
  | {
      type: 'click';
      x: number;
      y: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
    }
  | {
      type: 'move';
      x: number;
      y: number;
    }
  | {
      type: 'wheel';
      x?: number;
      y?: number;
      deltaX: number;
      deltaY: number;
    }
  | {
      type: 'type';
      text: string;
    }
  | {
      type: 'key';
      key: string;
    }
  | {
      type: 'navigate';
      url?: string;
      host?: string;
      port?: number;
      path?: string;
    }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload' }
  | { type: 'viewport'; viewport: PreviewViewportMode }
  | { type: 'clear-console' };

export interface PreviewSnapshotResponse {
  sessionId: string;
  deviceId?: string;
  deviceName?: string;
  mode: PreviewRenderMode;
  url: string;
  title: string;
  viewport: PreviewViewportMode;
  width: number;
  height: number;
  mimeType: 'image/png' | null;
  base64: string | null;
  dataUrl: string | null;
  consoleErrorCount: number;
  consoleErrors: PreviewConsoleEntry[];
  capturedAt: string;
  contextSnippet: string;
  fallbackReason?: string;
}

export interface DeletePreviewSessionResponse {
  deleted: true;
  sessionId: string;
  activeSessions: number;
}

export function formatPreviewContextSnippet(input: {
  title: string;
  url: string;
  width: number;
  height: number;
  viewport: PreviewViewportMode;
  consoleErrorCount: number;
  deviceName?: string;
}): string {
  const title = input.title.trim() || input.url;
  const errLabel =
    input.consoleErrorCount > 0
      ? `${input.consoleErrorCount} console error${input.consoleErrorCount === 1 ? '' : 's'}`
      : '0 console errors';
  const devicePart = input.deviceName?.trim() ? ` · ${input.deviceName.trim()}` : '';
  return `[Preview Snapshot] ${title} (${input.url}${devicePart} · ${input.viewport} ${input.width}x${input.height} · ${errLabel})`;
}

export function formatSnapshotComposerMarkdown(input: {
  title: string;
  url: string;
  viewport: PreviewViewportMode;
  width: number;
  height: number;
  consoleErrorCount: number;
  deviceName?: string;
}): string {
  const title = input.title.trim() || input.url;
  const deviceLabel = input.deviceName?.trim() || 'Local';
  const lines = [
    `> **Preview Screenshot** · \`${title.replaceAll('`', "'")}\``,
    `> - URL: \`${input.url}\``,
    `> - Device: \`${deviceLabel}\` · Viewport: \`${input.viewport}\` (\`${input.width}×${input.height}\`) · Console errors: \`${input.consoleErrorCount}\``,
  ];
  return lines.join('\n');
}

export function formatPickedElementMarkdown(el: PreviewPickedElement): string {
  const tag = el.tag || 'element';
  const selector = el.selector || tag;
  const title = el.title?.trim() || el.url;
  const lines = [`> **Selected Element** (\`<${tag}>\`)`, `> - Selector: \`${selector}\``];
  if (el.text) {
    const cleanText = el.text.replace(/\s+/g, ' ').trim().slice(0, 140).replaceAll('`', "'");
    if (cleanText) lines.push(`> - Text: \`${cleanText}\``);
  }
  const attrs: string[] = [];
  if (el.id) attrs.push(`id="${el.id}"`);
  if (el.testId) attrs.push(`data-testid="${el.testId}"`);
  if (el.role) attrs.push(`role="${el.role}"`);
  if (el.ariaLabel) attrs.push(`aria-label="${el.ariaLabel.slice(0, 60)}"`);
  if (el.href) attrs.push(`href="${el.href.slice(0, 100)}"`);
  if (attrs.length) {
    lines.push(`> - Attributes: \`${attrs.join(' ')}\``);
  }
  if (el.rect) {
    lines.push(
      `> - Position: \`x=${Math.round(el.rect.x)}, y=${Math.round(el.rect.y)}, ${Math.round(el.rect.width)}×${Math.round(el.rect.height)}\` (viewport \`${el.viewportWidth}×${el.viewportHeight}\`)`,
    );
  }
  const devicePart = el.deviceName?.trim() ? ` · \`${el.deviceName.trim()}\`` : '';
  lines.push(`> - Page: \`${title.replaceAll('`', "'")}\` (\`${el.url}\`${devicePart})`);
  return lines.join('\n');
}
