import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { filesLimits } from './model.ts';

const sessionIdSchema = { type: 'string', minLength: 1, maxLength: 200 };
const relPathSchema = { type: 'string', maxLength: filesLimits.maxPathChars };

function buildQuery(entries: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined && String(value).length > 0) {
      params.set(key, String(value));
    }
  }
  return params.toString();
}

export const filesTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'files_tree',
    title: 'List workspace directory tree',
    description:
      'Read-only listing of files and subdirectories inside the sandboxed working directory (cwd) of a Pier session on its local or remote device.',
    access: 'read',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: sessionIdSchema,
        path: relPathSchema,
        depth: { type: 'integer', minimum: 1, maximum: filesLimits.maxTreeDepth },
        maxEntries: { type: 'integer', minimum: 1, maximum: filesLimits.maxEntriesCeiling },
      },
    },
    handler: (args, ctx) => {
      const query = buildQuery({
        sessionId: String(args.sessionId),
        path: typeof args.path === 'string' ? args.path : undefined,
        depth: typeof args.depth === 'number' ? args.depth : undefined,
        maxEntries: typeof args.maxEntries === 'number' ? args.maxEntries : undefined,
      });
      return ctx.request({
        method: 'GET',
        url: `/api/plugins/files/tree?${query}`,
      });
    },
  },
  {
    name: 'files_read',
    title: 'Read workspace file',
    description:
      'Read a UTF-8 text file (up to 1 MiB) or inspect binary metadata inside the sandboxed working directory of a Pier session across local or remote devices.',
    access: 'read',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'path'],
      properties: {
        sessionId: sessionIdSchema,
        path: { type: 'string', minLength: 1, maxLength: filesLimits.maxPathChars },
      },
    },
    handler: (args, ctx) => {
      const query = buildQuery({
        sessionId: String(args.sessionId),
        path: String(args.path),
      });
      return ctx.request({
        method: 'GET',
        url: `/api/plugins/files/read?${query}`,
      });
    },
  },
  {
    name: 'files_search',
    title: 'Search workspace files',
    description:
      'Search file names and text snippets inside the sandboxed working directory of a Pier session across local or remote devices.',
    access: 'read',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'query'],
      properties: {
        sessionId: sessionIdSchema,
        query: { type: 'string', minLength: 1, maxLength: filesLimits.maxSearchQueryChars },
        mode: { type: 'string', enum: ['name', 'content', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: filesLimits.maxSearchLimit },
        path: relPathSchema,
      },
    },
    handler: (args, ctx) => {
      const query = buildQuery({
        sessionId: String(args.sessionId),
        query: String(args.query),
        mode: typeof args.mode === 'string' ? args.mode : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        path: typeof args.path === 'string' ? args.path : undefined,
      });
      return ctx.request({
        method: 'GET',
        url: `/api/plugins/files/search?${query}`,
      });
    },
  },
];
