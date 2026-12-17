import {
  applyEdits,
  findNodeAtLocation,
  getNodeValue,
  modify,
  parseTree,
  type ParseError,
} from 'jsonc-parser';
import { PierError } from '@ai-pier/core';
import {
  canonicalizePayload,
  envVarRefInlinePattern,
  envVarRefPattern,
  type McpHttpPayload,
  type McpPayload,
  type McpStdioPayload,
} from '../model.ts';
import {
  atomicWriteFile,
  contractHome,
  expandHome,
  safeReadFile,
  safeRemoveFile,
} from './index.ts';

export type JsonMcpFormat = 'json-claude' | 'json-agy';

export interface JsonRollbackEntry {
  key: string;
  beforeValue: unknown;
  afterValue: unknown;
  existedBefore: boolean;
}

export interface JsonRollbackSnapshot {
  kind: JsonMcpFormat;
  filePath: string;
  fileExistedBefore: boolean;
  entries: JsonRollbackEntry[];
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + stableJson(v)).join(',') + '}';
}

export function parseJsonMcpServers(rawText: string | null): Record<string, unknown> {
  if (rawText === null || rawText.trim() === '') return {};
  const errors: ParseError[] = [];
  const tree = parseTree(rawText, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 || !tree || tree.type !== 'object') {
    throw new PierError(
      'corrupt_config',
      '目标 JSON 配置文件语法损坏或根节点非对象，已停止同步以避免破坏原配置。',
      409,
    );
  }
  const root = getNodeValue(tree) as Record<string, unknown>;
  if (root.mcpServers === undefined) return {};
  if (!root.mcpServers || typeof root.mcpServers !== 'object' || Array.isArray(root.mcpServers)) {
    throw new PierError('corrupt_config', '目标 JSON 文件中的 mcpServers 字段不是对象。', 409);
  }
  return root.mcpServers as Record<string, unknown>;
}

function mcpUsesEnvVarRef(payload: McpPayload): boolean {
  if (payload.transport === 'stdio') {
    return Object.values(payload.env ?? {}).some((v) => envVarRefInlinePattern.test(v));
  }
  if (payload.bearerTokenEnvVar) return true;
  return Object.values(payload.headers ?? {}).some((v) => envVarRefInlinePattern.test(v));
}

const MANAGED_JSON_MCP_KEYS = new Set([
  'command',
  'args',
  'cwd',
  'env',
  'disabled',
  'type',
  'transport',
  'url',
  'serverUrl',
  'headers',
]);

export function toNativeJsonMcp(
  payload: McpPayload,
  format: JsonMcpFormat,
  homeDir: string,
  supportsEnvVarRef = true,
  existingEntry?: unknown,
): Record<string, unknown> {
  if (!supportsEnvVarRef && mcpUsesEnvVarRef(payload)) {
    throw new PierError(
      'env_ref_unsupported',
      '目标运行时不支持环境变量引用，已跳过该 MCP 投影（绝不展开明文密钥写盘）。',
      422,
    );
  }

  let out: Record<string, unknown>;
  if (payload.transport === 'stdio') {
    out = {
      command: expandHome(payload.command, homeDir),
    };
    if (payload.args && payload.args.length > 0) {
      out.args = payload.args.map((a) => expandHome(a, homeDir));
    }
    if (payload.cwd) {
      out.cwd = expandHome(payload.cwd, homeDir);
    }
    if (payload.env && Object.keys(payload.env).length > 0) {
      out.env = Object.fromEntries(
        Object.entries(payload.env).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    if (payload.enabled === false) {
      out.disabled = true;
    }
  } else {
    const headers: Record<string, string> = {};
    if (payload.headers) {
      for (const [k, v] of Object.entries(payload.headers)) {
        headers[k] = v;
      }
    }
    if (payload.bearerTokenEnvVar && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer \${${payload.bearerTokenEnvVar}}`;
    }
    const sortedHeaders = Object.keys(headers).length
      ? Object.fromEntries(Object.entries(headers).sort(([a], [b]) => a.localeCompare(b)))
      : undefined;

    if (format === 'json-agy') {
      out = {
        serverUrl: payload.url,
        ...(payload.transport === 'sse' ? { transport: 'sse' } : {}),
        ...(sortedHeaders ? { headers: sortedHeaders } : {}),
        ...(payload.enabled === false ? { disabled: true } : {}),
      };
    } else {
      out = {
        type: payload.transport,
        url: payload.url,
        ...(sortedHeaders ? { headers: sortedHeaders } : {}),
        ...(payload.enabled === false ? { disabled: true } : {}),
      };
    }
  }

  // Preserve unmanaged native fields (e.g. autoApprove, disabledTools, timeout) on existing entries.
  if (existingEntry && typeof existingEntry === 'object' && !Array.isArray(existingEntry)) {
    for (const [k, v] of Object.entries(existingEntry as Record<string, unknown>)) {
      if (!MANAGED_JSON_MCP_KEYS.has(k) && v !== undefined) {
        out[k] = structuredClone(v);
      }
    }
  }
  return out;
}

export function fromNativeJsonMcp(
  entry: unknown,
  format: JsonMcpFormat,
  homeDir: string,
): McpPayload {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new PierError('corrupt_config', 'MCP 配置条目不是合法对象。', 409);
  }
  const obj = entry as Record<string, unknown>;
  const enabled = obj.disabled === true ? false : undefined;

  if (typeof obj.command === 'string' && obj.command.trim()) {
    const args = Array.isArray(obj.args)
      ? obj.args
          .filter((x): x is string => typeof x === 'string')
          .map((a) => contractHome(a, homeDir))
      : undefined;
    const cwd =
      typeof obj.cwd === 'string' && obj.cwd.trim() ? contractHome(obj.cwd, homeDir) : undefined;
    const env: Record<string, string> = {};
    if (obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)) {
      for (const [k, v] of Object.entries(obj.env as Record<string, unknown>)) {
        if (typeof v === 'string') env[k] = v;
      }
    }
    const stdio: McpStdioPayload = {
      transport: 'stdio',
      command: contractHome(obj.command, homeDir),
      ...(args?.length ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(enabled === false ? { enabled: false } : {}),
    };
    return canonicalizePayload('mcp', stdio) as McpPayload;
  }

  const rawUrl =
    format === 'json-agy'
      ? typeof obj.serverUrl === 'string'
        ? obj.serverUrl
        : typeof obj.url === 'string'
          ? obj.url
          : ''
      : typeof obj.url === 'string'
        ? obj.url
        : '';
  if (!rawUrl.trim()) {
    throw new PierError('corrupt_config', 'MCP 配置条目缺少 command 或 url。', 409);
  }

  const transport: 'http' | 'sse' = obj.type === 'sse' || obj.transport === 'sse' ? 'sse' : 'http';
  const headers: Record<string, string> = {};
  let bearerTokenEnvVar: string | undefined;

  if (obj.headers && typeof obj.headers === 'object' && !Array.isArray(obj.headers)) {
    for (const [k, v] of Object.entries(obj.headers as Record<string, unknown>)) {
      if (typeof v !== 'string') continue;
      if (k.toLowerCase() === 'authorization') {
        const m = /^Bearer\s+(\$\{[A-Za-z_][A-Za-z0-9_]*\})$/.exec(v.trim());
        if (m) {
          const inner = envVarRefPattern.exec(m[1]);
          if (inner) {
            bearerTokenEnvVar = inner[1];
            continue;
          }
        }
      }
      headers[k] = v;
    }
  }

  const http: McpHttpPayload = {
    transport,
    url: rawUrl.trim(),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
    ...(enabled === false ? { enabled: false } : {}),
  };
  return canonicalizePayload('mcp', http) as McpPayload;
}

/**
 * Surgically deletes `mcpServers[key]` while preserving all adjacent unmanaged JSONC comments
 * (`// ...` and `/* ... *\/`) that `jsonc-parser`'s `modify(..., undefined)` would otherwise strip.
 */
function deleteJsoncMcpProperty(text: string, key: string): string {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 || !tree) return text;
  const parent = findNodeAtLocation(tree, ['mcpServers']);
  if (!parent || parent.type !== 'object' || !parent.children?.length) return text;

  const idx = parent.children.findIndex(
    (child) =>
      child.type === 'property' &&
      child.children?.[0]?.type === 'string' &&
      getNodeValue(child.children[0]) === key,
  );
  if (idx === -1) return text;

  const prop = parent.children[idx];
  const hasPrev = idx > 0;
  const hasNext = idx < parent.children.length - 1;

  // Expand start backwards across horizontal whitespace on the property's own line if nothing else precedes it on that line
  let delStart = prop.offset;
  let lineStart = delStart;
  while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') {
    lineStart--;
  }
  if (/^[ \t]*$/.test(text.slice(lineStart, delStart))) {
    delStart = lineStart;
  }

  // Find comma immediately after prop (skipping horizontal whitespace only so trailing comments stay intact)
  let delEnd = prop.offset + prop.length;
  let scan = delEnd;
  while (scan < text.length && (text[scan] === ' ' || text[scan] === '\t')) scan++;
  if (text[scan] === ',') {
    delEnd = scan + 1;
    // Also consume a single trailing newline if only whitespace follows the comma on that line
    let afterComma = delEnd;
    while (afterComma < text.length && (text[afterComma] === ' ' || text[afterComma] === '\t')) {
      afterComma++;
    }
    if (text[afterComma] === '\r' && text[afterComma + 1] === '\n') {
      delEnd = afterComma + 2;
    } else if (text[afterComma] === '\n') {
      delEnd = afterComma + 1;
    }
  } else {
    // No comma right after prop; consume single trailing newline if only whitespace follows on that line
    let afterProp = delEnd;
    while (afterProp < text.length && (text[afterProp] === ' ' || text[afterProp] === '\t')) {
      afterProp++;
    }
    if (text[afterProp] === '\r' && text[afterProp + 1] === '\n') {
      delEnd = afterProp + 2;
    } else if (text[afterProp] === '\n') {
      delEnd = afterProp + 1;
    }
  }

  let nextText = text.slice(0, delStart) + text.slice(delEnd);

  // If we deleted the LAST property and a previous sibling exists, strip ONLY the single trailing comma right after the previous sibling
  if (!hasNext && hasPrev) {
    const prev = parent.children[idx - 1];
    let p = prev.offset + prev.length;
    while (p < delStart) {
      if (
        nextText[p] === ' ' ||
        nextText[p] === '\t' ||
        nextText[p] === '\r' ||
        nextText[p] === '\n'
      ) {
        p++;
        continue;
      }
      if (nextText[p] === '/' && nextText[p + 1] === '/') {
        while (p < delStart && nextText[p] !== '\n') p++;
        continue;
      }
      if (nextText[p] === '/' && nextText[p + 1] === '*') {
        p += 2;
        while (p + 1 < delStart && !(nextText[p] === '*' && nextText[p + 1] === '/')) p++;
        p += 2;
        continue;
      }
      if (nextText[p] === ',') {
        nextText = nextText.slice(0, p) + nextText.slice(p + 1);
      }
      break;
    }
  }

  return nextText;
}

function applyJsonMcpMutation(text: string, key: string, value: unknown): string {
  if (value === undefined) {
    return deleteJsoncMcpProperty(text, key);
  }
  const edits = modify(text, ['mcpServers', key], value, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
  });
  return applyEdits(text, edits);
}

export function editJsonMcpFile(
  currentText: string | null,
  mutations: ReadonlyArray<{ key: string; value: Record<string, unknown> | undefined }>,
): { nextText: string; entries: JsonRollbackEntry[] } {
  const existingServers = parseJsonMcpServers(currentText);
  let text = currentText !== null && currentText.trim() !== '' ? currentText : '{}\n';
  const entries: JsonRollbackEntry[] = [];

  for (const mut of mutations) {
    const existedBefore = Object.hasOwn(existingServers, mut.key);
    const beforeValue = existedBefore ? structuredClone(existingServers[mut.key]) : undefined;
    text = applyJsonMcpMutation(text, mut.key, mut.value);
    entries.push({
      key: mut.key,
      beforeValue,
      afterValue: mut.value !== undefined ? structuredClone(mut.value) : undefined,
      existedBefore,
    });
  }

  if (!text.endsWith('\n')) text += '\n';
  // Post-validate edited JSON
  parseJsonMcpServers(text);
  return { nextText: text, entries };
}

export async function writeJsonMcpFile(
  allowedBaseDir: string,
  filePath: string,
  format: JsonMcpFormat,
  mutations: ReadonlyArray<{ key: string; value: Record<string, unknown> | undefined }>,
): Promise<JsonRollbackSnapshot> {
  const currentText = await safeReadFile(allowedBaseDir, filePath);
  const { nextText, entries } = editJsonMcpFile(currentText, mutations);
  await atomicWriteFile(allowedBaseDir, filePath, nextText);
  return {
    kind: format,
    filePath,
    fileExistedBefore: currentText !== null,
    entries,
  };
}

export async function rollbackJsonMcpFile(
  allowedBaseDir: string,
  snapshot: JsonRollbackSnapshot,
): Promise<void> {
  const currentText = await safeReadFile(allowedBaseDir, snapshot.filePath);
  const currentServers = parseJsonMcpServers(currentText);

  for (const entry of snapshot.entries) {
    const currentValue = Object.hasOwn(currentServers, entry.key)
      ? currentServers[entry.key]
      : undefined;
    if (stableJson(currentValue) !== stableJson(entry.afterValue)) {
      throw new PierError(
        'rollback_conflict',
        `JSON 配置 ${snapshot.filePath} 中的受管 MCP 项 "${entry.key}" 在应用后被手工修改，已拒绝覆盖回滚。`,
        409,
      );
    }
  }

  let text = currentText !== null && currentText.trim() !== '' ? currentText : '{}\n';
  for (const entry of snapshot.entries) {
    const restoreVal = entry.existedBefore ? entry.beforeValue : undefined;
    text = applyJsonMcpMutation(text, entry.key, restoreVal);
  }
  if (!text.endsWith('\n')) text += '\n';
  parseJsonMcpServers(text);

  if (!snapshot.fileExistedBefore) {
    const errors: ParseError[] = [];
    const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
    const root = tree ? (getNodeValue(tree) as Record<string, unknown>) : {};
    const topKeys = Object.keys(root);
    const mcpEmpty =
      !root.mcpServers ||
      (typeof root.mcpServers === 'object' &&
        Object.keys(root.mcpServers as Record<string, unknown>).length === 0);
    if (
      (topKeys.length === 0 || (topKeys.length === 1 && topKeys[0] === 'mcpServers' && mcpEmpty)) &&
      !/\/\/|\/\*/.test(text)
    ) {
      await safeRemoveFile(allowedBaseDir, snapshot.filePath);
      return;
    }
  }

  await atomicWriteFile(allowedBaseDir, snapshot.filePath, text);
}
