import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { PierMcpAccess, PierMcpToolsMode } from '@ai-pier/core';
import {
  PIER_TOOLS_SEARCH_NAME,
  PIER_TOOL_CALL_NAME,
  reservedMcpMetaToolNames,
  type PluginAgentToolExposure,
} from '@ai-pier/core/plugin';
import { compactMcpInputSchema, normalizeMcpInputSchema } from './agent-mcp-schema.ts';

export { compactMcpInputSchema, normalizeMcpInputSchema } from './agent-mcp-schema.ts';
export { PIER_TOOLS_SEARCH_NAME, PIER_TOOL_CALL_NAME };
export const META_TOOL_NAMES: ReadonlySet<string> = reservedMcpMetaToolNames;

/** Core hot-path MCP tools exposed in `compact` mode for workspace/grouped sessions. */
export const CORE_EAGER_MCP_TOOLS: ReadonlySet<string> = new Set([
  'workspace_devices',
  'sessions_find',
  'session_read',
  'session_send',
  'session_wait',
  'session_fork',
  'workspace_session_create',
  'operation_get',
  'providers_list',
]);

/** Lightweight core MCP tools exposed eagerly for standalone (ungrouped) sessions. */
export const STANDALONE_CORE_EAGER_MCP_TOOLS: ReadonlySet<string> = new Set([
  'workspace_devices',
  'sessions_find',
  'session_read',
  'session_send',
  'session_wait',
  'operation_get',
  'providers_list',
]);

export type McpSessionScope = 'workspace' | 'grouped' | 'standalone';

export function resolveCoreToolExposure(name: string): PluginAgentToolExposure {
  return CORE_EAGER_MCP_TOOLS.has(name) ? 'eager' : 'deferred';
}

export function resolvePluginToolExposure(
  exposure?: PluginAgentToolExposure,
): PluginAgentToolExposure {
  return exposure === 'eager' ? 'eager' : 'deferred';
}

export function extractToolDomainPrefix(name: string): string {
  const idx = name.indexOf('_');
  return idx > 0 ? name.slice(0, idx) : name;
}

export function summarizeDeferredDomains(tools: readonly Tool[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const prefix = extractToolDomainPrefix(tool.name);
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }
  const sorted: Record<string, number> = {};
  for (const [prefix, count] of [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    sorted[prefix] = count;
  }
  return sorted;
}

export const pierToolsSearchInput = z.strictObject({
  query: z.string().max(200).optional(),
  prefix: z.string().max(64).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

export const pierToolCallInput = z.strictObject({
  name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

export interface RegisteredMcpTool {
  tool: Tool;
  exposure: PluginAgentToolExposure;
  origin?: 'core' | 'plugin';
  access?: PierMcpAccess;
}

export interface SearchDeferredToolsResult {
  totalDeferred: number;
  matched: number;
  domains: Record<string, number>;
  tools: Array<{
    name: string;
    title?: string;
    description?: string;
    inputSchema: Tool['inputSchema'];
    annotations?: Tool['annotations'];
  }>;
}

export function searchDeferredTools(
  deferredTools: readonly Tool[],
  input: z.output<typeof pierToolsSearchInput>,
): SearchDeferredToolsResult {
  const normalizedPrefix = input.prefix?.trim().toLowerCase() ?? '';
  const terms = (input.query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);

  const filtered = deferredTools.filter((tool) => {
    if (normalizedPrefix && !tool.name.toLowerCase().startsWith(normalizedPrefix)) {
      return false;
    }
    if (terms.length === 0) return true;
    const haystack = `${tool.name}\n${tool.title ?? ''}\n${tool.description ?? ''}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });

  return {
    totalDeferred: deferredTools.length,
    matched: filtered.length,
    domains: summarizeDeferredDomains(deferredTools),
    tools: filtered.slice(0, input.limit).map((tool) => ({
      name: tool.name,
      ...(tool.title !== undefined && { title: tool.title }),
      ...(tool.description !== undefined && { description: tool.description }),
      inputSchema: tool.inputSchema,
      ...(tool.annotations !== undefined && { annotations: tool.annotations }),
    })),
  };
}

export interface BuildMcpToolCatalogOptions {
  toolsMode: PierMcpToolsMode;
  access: PierMcpAccess;
  restricted: boolean;
  sessionScope?: McpSessionScope;
  invokeTarget: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
  formatResult: (data: object, isError?: boolean) => CallToolResult;
}

export interface McpToolCatalog {
  exposedTools: Tool[];
  deferredTools: Tool[];
  metaCalls: Map<string, (input: Record<string, unknown>) => Promise<CallToolResult>>;
}

function sanitizeTool(tool: Tool): Tool {
  return {
    ...tool,
    inputSchema: normalizeMcpInputSchema(tool.inputSchema as Record<string, unknown>),
  };
}

function compactTool(tool: Tool): Tool {
  const { title, ...rest } = tool;
  return {
    ...rest,
    ...(!tool.description && title !== undefined && { title }),
    inputSchema: compactMcpInputSchema(tool.inputSchema as Record<string, unknown>),
  };
}

export function resolveEffectiveToolExposure(
  entry: RegisteredMcpTool,
  sessionScope: McpSessionScope = 'workspace',
): PluginAgentToolExposure {
  if (entry.exposure !== 'eager') return 'deferred';
  if (sessionScope !== 'standalone') return 'eager';
  if (entry.origin === 'core') {
    return STANDALONE_CORE_EAGER_MCP_TOOLS.has(entry.tool.name) ? 'eager' : 'deferred';
  }
  const isReadOnly = entry.access === 'read' || entry.tool.annotations?.readOnlyHint === true;
  return isReadOnly ? 'eager' : 'deferred';
}

export function buildMcpToolCatalog(
  entries: readonly RegisteredMcpTool[],
  options: BuildMcpToolCatalogOptions,
): McpToolCatalog {
  const metaCalls = new Map<string, (input: Record<string, unknown>) => Promise<CallToolResult>>();

  if (options.restricted || options.toolsMode === 'full') {
    return {
      exposedTools: entries.map((entry) => sanitizeTool(entry.tool)),
      deferredTools: [],
      metaCalls,
    };
  }

  const sessionScope: McpSessionScope = options.sessionScope ?? 'workspace';
  const eagerTools: Tool[] = [];
  const deferredTools: Tool[] = [];
  for (const entry of entries) {
    if (resolveEffectiveToolExposure(entry, sessionScope) === 'eager') {
      eagerTools.push(compactTool(entry.tool));
    } else {
      deferredTools.push(sanitizeTool(entry.tool));
    }
  }

  if (deferredTools.length === 0) {
    return { exposedTools: eagerTools, deferredTools: [], metaCalls };
  }

  const domains = summarizeDeferredDomains(deferredTools);
  const domainSummary = Object.entries(domains)
    .map(([prefix, count]) => `${prefix}(${count})`)
    .join(', ');

  const searchTool: Tool = compactTool({
    name: PIER_TOOLS_SEARCH_NAME,
    title: '搜索延迟工具',
    description: `发现延迟工具（${deferredTools.length}；domains: ${domainSummary}），再用 pier_tool_call 调用。`,
    inputSchema: z.toJSONSchema(pierToolsSearchInput, {
      target: 'draft-7',
      io: 'input',
    }) as Tool['inputSchema'],
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  });

  const callTool: Tool = compactTool({
    name: PIER_TOOL_CALL_NAME,
    title: '调用已发现工具',
    description: '按 name 与 arguments 调用工具。',
    inputSchema: z.toJSONSchema(pierToolCallInput, {
      target: 'draft-7',
      io: 'input',
    }) as Tool['inputSchema'],
    annotations:
      options.access === 'read'
        ? {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          }
        : {
            readOnlyHint: false,
            openWorldHint: true,
          },
  });

  metaCalls.set(PIER_TOOLS_SEARCH_NAME, async (rawInput) => {
    const parsed = await pierToolsSearchInput.safeParseAsync(rawInput);
    if (!parsed.success) {
      return options.formatResult(
        { error: { code: 'invalid_request', message: 'Invalid tool arguments' } },
        true,
      );
    }
    return options.formatResult(searchDeferredTools(deferredTools, parsed.data));
  });

  metaCalls.set(PIER_TOOL_CALL_NAME, async (rawInput) => {
    const parsed = await pierToolCallInput.safeParseAsync(rawInput);
    if (!parsed.success) {
      return options.formatResult(
        { error: { code: 'invalid_request', message: 'Invalid tool arguments' } },
        true,
      );
    }
    if (META_TOOL_NAMES.has(parsed.data.name)) {
      return options.formatResult(
        {
          error: {
            code: 'invalid_request',
            message: 'Meta tools cannot be invoked via pier_tool_call.',
          },
        },
        true,
      );
    }
    return options.invokeTarget(parsed.data.name, parsed.data.arguments ?? {});
  });

  return {
    exposedTools: [...eagerTools, searchTool, callTool],
    deferredTools,
    metaCalls,
  };
}
