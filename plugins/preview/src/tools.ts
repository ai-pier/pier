import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';

const uuidSchema = { type: 'string', minLength: 1, maxLength: 128 };
const deviceIdSchema = { type: 'string', minLength: 1, maxLength: 128 };

export const previewTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'preview_devices',
    title: 'List preview-capable devices',
    description:
      'List local Hub and paired remote devices with online state and @ai-pier/plugin-preview availability.',
    access: 'read',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    handler: (_args, ctx) =>
      ctx.request({
        method: 'GET',
        url: '/api/plugins/preview/devices',
      }),
  },
  {
    name: 'preview_targets',
    title: 'List local or remote preview targets',
    description:
      'Discover listening localhost dev servers and active browser preview sessions on the local Hub or a paired remote device (loopback only, excluding Pier self ports).',
    access: 'read',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        deviceId: deviceIdSchema,
      },
    },
    handler: (args, ctx) => {
      const deviceId =
        typeof args.deviceId === 'string' && args.deviceId.trim() ? args.deviceId.trim() : '';
      const query = deviceId ? '?deviceId=' + encodeURIComponent(deviceId) : '';
      return ctx.request({
        method: 'GET',
        url: '/api/plugins/preview/targets' + query,
      });
    },
  },
  {
    name: 'preview_open',
    title: 'Open local or remote browser preview session',
    description:
      'Open an isolated loopback-only preview session (headless Chromium or read-only sandbox fallback) for a local or remote device dev server.',
    access: 'read-write',
    annotations: { openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        deviceId: deviceIdSchema,
        url: { type: 'string', minLength: 1, maxLength: 2048 },
        host: { type: 'string', enum: ['127.0.0.1', 'localhost', '[::1]'] },
        port: { type: 'integer', minimum: 1024, maximum: 65535 },
        path: { type: 'string', maxLength: 1024 },
        viewport: { type: 'string', enum: ['desktop', 'mobile'] },
        mode: { type: 'string', enum: ['auto', 'headless', 'sandbox'] },
      },
    },
    handler: (args, ctx) =>
      ctx.request({
        method: 'POST',
        url: '/api/plugins/preview/sessions',
        payload: args,
      }),
  },
  {
    name: 'preview_snapshot',
    title: 'Capture preview snapshot and telemetry',
    description:
      'Capture current URL, page title, console error count, and PNG snapshot metadata from an active local or remote browser preview session.',
    access: 'read-write',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: uuidSchema,
        fullPage: { type: 'boolean' },
      },
    },
    handler: async (args, ctx) => {
      const sessionId = String(args.sessionId);
      const res = (await ctx.request({
        method: 'POST',
        url: `/api/plugins/preview/sessions/${encodeURIComponent(sessionId)}/snapshot`,
        payload: args.fullPage ? { fullPage: true } : {},
      })) as Record<string, unknown>;
      // Omit multi-hundred-KB base64 payload from MCP text JSON unless needed; keep full telemetry & snippet.
      const { base64, dataUrl, ...rest } = res;
      return {
        ...rest,
        hasImage: typeof base64 === 'string' && base64.length > 0,
        imageBytes: typeof base64 === 'string' ? Buffer.byteLength(base64, 'base64') : 0,
        dataUrlPresent: typeof dataUrl === 'string' && dataUrl.length > 0,
      };
    },
  },
  {
    name: 'preview_close',
    title: 'Close preview session',
    description:
      'Destroy an active local or remote browser preview session and release its browser context.',
    access: 'read-write',
    annotations: { destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: uuidSchema,
      },
    },
    handler: (args, ctx) =>
      ctx.request({
        method: 'DELETE',
        url: `/api/plugins/preview/sessions/${encodeURIComponent(String(args.sessionId))}`,
      }),
  },
];
