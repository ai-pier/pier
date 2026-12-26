import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { PierMcpAccess, PierMcpToolsMode } from '@ai-pier/core';
import type { PluginAgentToolExposure } from '@ai-pier/core/plugin';
import { normalizeMcpInputSchema } from './agent-mcp-schema.ts';

export { normalizeMcpInputSchema } from './agent-mcp-schema.ts';

/** Core hot-path MCP tools always exposed in `compact` mode (subject to `access`). */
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

export const PIER_TOOLS_SEARCH_NAME = 'pier_tools_search';
export const PIER_TOOL_CALL_NAME = 'pier_tool_call';
export const META_TOOL_NAMES: ReadonlySet<string> = new Set([
  PIER_TOOLS_SEARCH_NAME,
  PIER_TOOL_CALL_NAME,
]);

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
  query: z
    .string()
    .max(200)
    .optional()
    .describe(
      '可选关键词（按空格分词 AND 匹配名称/标题/描述，不区分大小写）；省略时列出匹配前缀的全部延迟工具。',
    ),
  prefix: z
    .string()
    .max(64)
    .optional()
    .describe('可选工具名前缀过滤（如 "provider_"、"route_"、"session_"），不区分大小写。'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe('最多返回的工具数（默认 20，上限 50）。'),
});

export const pierToolCallInput = z.strictObject({
  name: z.string().min(1).max(128).describe('目标工具名称（由 pier_tools_search 返回）。'),
  arguments: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('传给目标工具的参数对象，须符合目标工具的 inputSchema。'),
});

export interface RegisteredMcpTool {
  tool: Tool;
  exposure: PluginAgentToolExposure;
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

export function buildMcpToolCatalog(
  entries: readonly RegisteredMcpTool[],
  options: BuildMcpToolCatalogOptions,
): McpToolCatalog {
  const sanitizedEntries = entries.map((entry) => ({
    exposure: entry.exposure,
    tool: sanitizeTool(entry.tool),
  }));

  const metaCalls = new Map<string, (input: Record<string, unknown>) => Promise<CallToolResult>>();

  if (options.restricted || options.toolsMode === 'full') {
    return {
      exposedTools: sanitizedEntries.map((entry) => entry.tool),
      deferredTools: [],
      metaCalls,
    };
  }

  const eagerTools: Tool[] = [];
  const deferredTools: Tool[] = [];
  for (const entry of sanitizedEntries) {
    if (entry.exposure === 'eager') {
      eagerTools.push(entry.tool);
    } else {
      deferredTools.push(entry.tool);
    }
  }

  if (deferredTools.length === 0) {
    return { exposedTools: eagerTools, deferredTools: [], metaCalls };
  }

  const domains = summarizeDeferredDomains(deferredTools);
  const domainSummary = Object.entries(domains)
    .map(([prefix, count]) => `${prefix}(${count})`)
    .join(', ');

  const searchTool: Tool = {
    name: PIER_TOOLS_SEARCH_NAME,
    title: '按需搜索延迟工具',
    description: `按需发现未默认展开的扩展/管理类工具（当前 ${deferredTools.length} 个；domains: ${domainSummary}）。传入 query 或 prefix 获取完整 inputSchema，再用 pier_tool_call 调用。`,
    inputSchema: normalizeMcpInputSchema(
      z.toJSONSchema(pierToolsSearchInput, { target: 'draft-7', io: 'input' }) as Record<
        string,
        unknown
      >,
    ),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  };

  const callTool: Tool = {
    name: PIER_TOOL_CALL_NAME,
    title: '按名称调用已发现工具',
    description:
      '调用通过 pier_tools_search 发现的延迟工具（或任意已授权工具）。传目标工具名 name 与符合其 inputSchema 的 arguments 对象。',
    inputSchema: normalizeMcpInputSchema(
      z.toJSONSchema(pierToolCallInput, { target: 'draft-7', io: 'input' }) as Record<
        string,
        unknown
      >,
    ),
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
  };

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
