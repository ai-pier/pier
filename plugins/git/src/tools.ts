import type { PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { gitLimits } from './model.ts';

const sessionIdSchema = { type: 'string', minLength: 1, maxLength: 200 };

/** Strictly read-only Git MCP tools exposed by `@ai-pier/plugin-git`. */
export const gitTools: readonly PluginAgentToolDefinition[] = [
  {
    name: 'git_status',
    title: 'Inspect session Git status',
    description:
      'Inspect branch name, ahead/behind counts, staged files, and unstaged changes in a local or remote Pier session repository.',
    access: 'read',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: sessionIdSchema,
      },
    },
    handler: (args, ctx) => {
      const qs = new URLSearchParams({ sessionId: String(args.sessionId) });
      return ctx.request({
        method: 'GET',
        url: `/api/plugins/git/status?${qs.toString()}`,
      });
    },
  },
  {
    name: 'git_diff',
    title: 'Read session Git unified diff',
    description:
      'Read unified Git diff for a session working tree, staged index, single file, or commit (with automatic 256 KiB truncation protection).',
    access: 'read',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: sessionIdSchema,
        file: { type: 'string', minLength: 1, maxLength: 2048 },
        staged: { type: 'boolean' },
        commit: { type: 'string', minLength: 4, maxLength: 64 },
        full: { type: 'boolean' },
      },
    },
    handler: (args, ctx) => {
      const qs = new URLSearchParams({ sessionId: String(args.sessionId) });
      if (typeof args.file === 'string' && args.file) qs.set('file', args.file);
      if (args.staged === true) qs.set('staged', '1');
      if (typeof args.commit === 'string' && args.commit) qs.set('commit', args.commit);
      if (args.full === true) qs.set('full', '1');
      return ctx.request({
        method: 'GET',
        url: `/api/plugins/git/diff?${qs.toString()}`,
      });
    },
  },
  {
    name: 'git_log',
    title: 'List recent Git commits for session',
    description:
      'Read recent Git commit history entries for a local or remote Pier session repository.',
    access: 'read',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: sessionIdSchema,
        limit: { type: 'integer', minimum: 1, maximum: gitLimits.maxLogLimit },
      },
    },
    handler: (args, ctx) => {
      const qs = new URLSearchParams({ sessionId: String(args.sessionId) });
      if (typeof args.limit === 'number') qs.set('limit', String(args.limit));
      return ctx.request({
        method: 'GET',
        url: `/api/plugins/git/log?${qs.toString()}`,
      });
    },
  },
];
