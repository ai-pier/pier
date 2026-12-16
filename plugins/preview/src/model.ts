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
  maxTypeChars: 2000,
  navigationTimeoutMs: 15_000,
  sandboxTimeoutMs: 10_000,
  sessionIdleTtlMs: 30 * 60 * 1000,
  maxRedirects: 3,
} as const;

export interface PreviewTarget {
  host: '127.0.0.1' | 'localhost' | '[::1]';
  port: number;
  protocol: 'http' | 'https';
  url: string;
  label: string;
  httpStatus?: number;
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
  mode: PreviewRenderMode;
  headlessAvailable: boolean;
  headlessReason?: string;
  excludedPorts: number[];
  targets: PreviewTarget[];
  sessions: PreviewSessionSummary[];
}

export interface CreatePreviewSessionInput {
  url?: string;
  host?: string;
  port?: number;
  path?: string;
  viewport?: PreviewViewportMode;
  mode?: PreviewRequestedMode;
}

export interface PreviewFrameResponse {
  sessionId: string;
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
}): string {
  const title = input.title.trim() || input.url;
  const errLabel =
    input.consoleErrorCount > 0
      ? `${input.consoleErrorCount} console error${input.consoleErrorCount === 1 ? '' : 's'}`
      : '0 console errors';
  return `[Preview Snapshot] ${title} (${input.url} · ${input.viewport} ${input.width}x${input.height} · ${errLabel})`;
}
