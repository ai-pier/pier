import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { PierError } from '@ai-pier/core';
import {
  canonicalizePayload,
  envVarNamePattern,
  envVarRefInlinePattern,
  envVarRefPattern,
  normalizeLineEndings,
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

export interface TomlRollbackEntry {
  key: string;
  existedBefore: boolean;
  beforeParsed: unknown;
  afterParsed: unknown;
  beforeRawBlocks: string[];
}

export interface TomlRollbackSnapshot {
  kind: 'toml-codex';
  filePath: string;
  fileExistedBefore: boolean;
  entries: TomlRollbackEntry[];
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

export function parseTomlMcpServers(rawText: string | null): Record<string, unknown> {
  if (rawText === null || rawText.trim() === '') return {};
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(normalizeLineEndings(rawText)) as Record<string, unknown>;
  } catch (err) {
    const loc = err as { line?: unknown; column?: unknown };
    const pos =
      typeof loc?.line === 'number'
        ? `（第 ${loc.line} 行${typeof loc.column === 'number' ? `第 ${loc.column} 列` : ''}）`
        : '';
    throw new PierError(
      'corrupt_config',
      `Codex config.toml 语法解析失败${pos}，已停止同步以避免损坏原配置。`,
      409,
    );
  }
  if (parsed.mcp_servers === undefined) return {};
  if (
    !parsed.mcp_servers ||
    typeof parsed.mcp_servers !== 'object' ||
    Array.isArray(parsed.mcp_servers)
  ) {
    throw new PierError('corrupt_config', 'config.toml 中的 mcp_servers 字段不是表结构。', 409);
  }
  return parsed.mcp_servers as Record<string, unknown>;
}

function tomlKey(segment: string): string {
  return /^[A-Za-z0-9_-]+$/.test(segment) ? segment : JSON.stringify(segment);
}

function tomlString(val: string): string {
  return JSON.stringify(val);
}

const MANAGED_TOML_MCP_KEYS = new Set([
  'command',
  'args',
  'cwd',
  'enabled',
  'env_vars',
  'env',
  'url',
  'bearer_token_env_var',
  'http_headers',
  'env_http_headers',
]);

function extractPreservedTomlExtras(
  key: string,
  existingEntry?: unknown,
): { topLines: string[]; subTableLines: string[] } {
  if (!existingEntry || typeof existingEntry !== 'object' || Array.isArray(existingEntry)) {
    return { topLines: [], subTableLines: [] };
  }
  const extraEntries = Object.entries(existingEntry as Record<string, unknown>)
    .filter(([k, v]) => !MANAGED_TOML_MCP_KEYS.has(k) && v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  if (extraEntries.length === 0) {
    return { topLines: [], subTableLines: [] };
  }
  const serialized = normalizeLineEndings(
    stringifyToml({ mcp_servers: { [key]: Object.fromEntries(extraEntries) } }),
  ).replace(/\n$/, '');
  const rawLines = serialized ? serialized.split('\n') : [];
  const sections = scanTomlSections(rawLines);
  const topLines: string[] = [];
  const subTableLines: string[] = [];
  for (const sec of sections) {
    if (!sec.header || sec.header[0] !== 'mcp_servers' || sec.header[1] !== key) continue;
    if (sec.header.length === 2) {
      for (const ln of rawLines.slice(sec.startLine + 1, sec.endLine)) {
        if (ln.trim() !== '') topLines.push(ln);
      }
    } else {
      const slice = rawLines.slice(sec.startLine, sec.endLine);
      while (slice.length > 0 && slice[slice.length - 1].trim() === '') slice.pop();
      if (slice.length > 0) subTableLines.push(...slice);
    }
  }
  return { topLines, subTableLines };
}

export function renderTomlMcpServerBlock(
  key: string,
  payload: McpPayload,
  homeDir: string,
  supportsEnvVarRef = true,
  existingEntry?: unknown,
): string {
  const usesEnvRef =
    payload.transport === 'stdio'
      ? Object.values(payload.env ?? {}).some((v) => envVarRefInlinePattern.test(v))
      : Boolean(payload.bearerTokenEnvVar) ||
        Object.values(payload.headers ?? {}).some((v) => envVarRefInlinePattern.test(v));

  if (!supportsEnvVarRef && usesEnvRef) {
    throw new PierError(
      'env_ref_unsupported',
      '目标运行时不支持环境变量引用，已跳过该 MCP 投影（绝不展开明文密钥写盘）。',
      422,
    );
  }

  const headerKey = `mcp_servers.${tomlKey(key)}`;
  const topLines: string[] = [`[${headerKey}]`];
  const subTableLines: string[] = [];
  const extras = extractPreservedTomlExtras(key, existingEntry);

  if (payload.transport === 'stdio') {
    topLines.push(`command = ${tomlString(expandHome(payload.command, homeDir))}`);
    if (payload.args && payload.args.length > 0) {
      const renderedArgs = payload.args.map((a) => tomlString(expandHome(a, homeDir))).join(', ');
      topLines.push(`args = [${renderedArgs}]`);
    }
    if (payload.cwd) {
      topLines.push(`cwd = ${tomlString(expandHome(payload.cwd, homeDir))}`);
    }
    if (payload.enabled === false) {
      topLines.push('enabled = false');
    }

    const envVars: string[] = [];
    const literalEnv: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(payload.env ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      const refMatch = envVarRefPattern.exec(v.trim());
      if (refMatch) {
        if (refMatch[1] !== k) {
          throw new PierError(
            'env_ref_unsupported',
            `Codex config.toml 的 env_vars 仅支持同名环境变量引用（${k} -> ${refMatch[1]} 无法安全重映射且拒绝明文展开）。`,
            422,
          );
        }
        envVars.push(refMatch[1]);
      } else if (envVarRefInlinePattern.test(v)) {
        throw new PierError(
          'env_ref_unsupported',
          `Codex config.toml 不支持复合环境变量模板（${k}），已跳过且绝不展开明文。`,
          422,
        );
      } else {
        literalEnv.push([k, v]);
      }
    }

    if (envVars.length > 0) {
      topLines.push(`env_vars = [${envVars.map(tomlString).join(', ')}]`);
    }
    if (literalEnv.length > 0) {
      subTableLines.push(`[${headerKey}.env]`);
      for (const [k, v] of literalEnv) {
        subTableLines.push(`${tomlKey(k)} = ${tomlString(v)}`);
      }
    }
    return [...topLines, ...extras.topLines, ...subTableLines, ...extras.subTableLines].join('\n');
  }

  if (payload.transport === 'sse') {
    throw new PierError(
      'transport_unsupported',
      'Codex config.toml 不支持无损表达 SSE MCP 传输协议，已跳过该投影以避免反向改写标准库。',
      422,
    );
  }

  topLines.push(`url = ${tomlString(payload.url)}`);
  if (payload.enabled === false) {
    topLines.push('enabled = false');
  }

  let bearerVar = payload.bearerTokenEnvVar;
  const envHeaders: Array<[string, string]> = [];
  const literalHeaders: Array<[string, string]> = [];

  for (const [hKey, hVal] of Object.entries(payload.headers ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const trimmed = hVal.trim();
    if (hKey.toLowerCase() === 'authorization') {
      const bearerMatch = /^Bearer\s+\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
      if (bearerMatch) {
        bearerVar = bearerVar ?? bearerMatch[1];
        continue;
      }
    }
    const pureRef = envVarRefPattern.exec(trimmed);
    if (pureRef) {
      envHeaders.push([hKey, pureRef[1]]);
    } else if (envVarRefInlinePattern.test(trimmed)) {
      throw new PierError(
        'env_ref_unsupported',
        `Codex config.toml 无法安全表达复合认证头 ${hKey}，已跳过且绝不展开明文。`,
        422,
      );
    } else {
      literalHeaders.push([hKey, trimmed]);
    }
  }

  if (bearerVar) {
    if (!envVarNamePattern.test(bearerVar)) {
      throw new PierError('secret_rejected', 'bearer_token_env_var 必须是环境变量名。', 400);
    }
    topLines.push(`bearer_token_env_var = ${tomlString(bearerVar)}`);
  }
  if (envHeaders.length > 0) {
    subTableLines.push(`[${headerKey}.env_http_headers]`);
    for (const [k, v] of envHeaders) {
      subTableLines.push(`${tomlKey(k)} = ${tomlString(v)}`);
    }
  }
  if (literalHeaders.length > 0) {
    subTableLines.push(`[${headerKey}.http_headers]`);
    for (const [k, v] of literalHeaders) {
      subTableLines.push(`${tomlKey(k)} = ${tomlString(v)}`);
    }
  }

  return [...topLines, ...extras.topLines, ...subTableLines, ...extras.subTableLines].join('\n');
}

export function fromNativeTomlMcp(entry: unknown, homeDir: string): McpPayload {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new PierError('corrupt_config', 'Codex MCP 配置节不是有效对象。', 409);
  }
  const obj = entry as Record<string, unknown>;
  const enabled = obj.enabled === false ? false : undefined;

  if (typeof obj.command === 'string' && obj.command.trim()) {
    const args = Array.isArray(obj.args)
      ? obj.args
          .filter((x): x is string => typeof x === 'string')
          .map((a) => contractHome(a, homeDir))
      : undefined;
    const cwd =
      typeof obj.cwd === 'string' && obj.cwd.trim() ? contractHome(obj.cwd, homeDir) : undefined;
    const env: Record<string, string> = {};
    if (obj.env_vars !== undefined) {
      if (!Array.isArray(obj.env_vars)) {
        throw new PierError('corrupt_config', 'Codex MCP 配置的 env_vars 必须是字符串数组。', 409);
      }
      for (const name of obj.env_vars) {
        if (typeof name !== 'string' || !envVarNamePattern.test(name)) {
          throw new PierError(
            'env_ref_unsupported',
            `Codex MCP 配置包含无法识别的 env_vars 项（${String(name)}），已拒绝解析以避免写回时丢失。`,
            422,
          );
        }
        env[name] = `\${${name}}`;
      }
    }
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

  if (typeof obj.url === 'string' && obj.url.trim()) {
    const headers: Record<string, string> = {};
    if (
      obj.http_headers &&
      typeof obj.http_headers === 'object' &&
      !Array.isArray(obj.http_headers)
    ) {
      for (const [k, v] of Object.entries(obj.http_headers as Record<string, unknown>)) {
        if (typeof v === 'string') headers[k] = v;
      }
    }
    if (obj.env_http_headers !== undefined) {
      if (
        !obj.env_http_headers ||
        typeof obj.env_http_headers !== 'object' ||
        Array.isArray(obj.env_http_headers)
      ) {
        throw new PierError(
          'corrupt_config',
          'Codex MCP 配置的 env_http_headers 必须是对象。',
          409,
        );
      }
      for (const [k, v] of Object.entries(obj.env_http_headers as Record<string, unknown>)) {
        if (typeof v !== 'string' || !envVarNamePattern.test(v)) {
          throw new PierError(
            'env_ref_unsupported',
            `Codex MCP 配置的 env_http_headers.${k} 不是合法环境变量名，已拒绝解析以避免写回时丢失。`,
            422,
          );
        }
        headers[k] = `\${${v}}`;
      }
    }
    let bearerTokenEnvVar: string | undefined;
    if (obj.bearer_token_env_var !== undefined) {
      if (
        typeof obj.bearer_token_env_var !== 'string' ||
        !envVarNamePattern.test(obj.bearer_token_env_var)
      ) {
        throw new PierError(
          'env_ref_unsupported',
          'Codex MCP 配置的 bearer_token_env_var 不是合法环境变量名，已拒绝解析以避免写回时丢失。',
          422,
        );
      }
      bearerTokenEnvVar = obj.bearer_token_env_var;
    }
    const http: McpHttpPayload = {
      transport: 'http',
      url: obj.url.trim(),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
      ...(enabled === false ? { enabled: false } : {}),
    };
    return canonicalizePayload('mcp', http) as McpPayload;
  }

  throw new PierError('corrupt_config', 'Codex MCP 配置缺少 command 或 url。', 409);
}

function parseTomlHeaderSegments(headerBody: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const len = headerBody.length;
  while (i < len) {
    while (i < len && (headerBody[i] === ' ' || headerBody[i] === '\t')) i++;
    if (i >= len) break;
    if (headerBody[i] === '"') {
      let str = '';
      i++;
      while (i < len && headerBody[i] !== '"') {
        if (headerBody[i] === '\\' && i + 1 < len) {
          i++;
          const esc = headerBody[i];
          str += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc;
        } else {
          str += headerBody[i];
        }
        i++;
      }
      if (headerBody[i] !== '"') return null;
      i++;
      segments.push(str);
    } else if (headerBody[i] === "'") {
      const start = ++i;
      while (i < len && headerBody[i] !== "'") i++;
      if (headerBody[i] !== "'") return null;
      segments.push(headerBody.slice(start, i));
      i++;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(headerBody[i])) i++;
      if (i === start) return null;
      segments.push(headerBody.slice(start, i));
    }
    while (i < len && (headerBody[i] === ' ' || headerBody[i] === '\t')) i++;
    if (i < len) {
      if (headerBody[i] !== '.') return null;
      i++;
    }
  }
  return segments.length ? segments : null;
}

function parseTableHeaderLine(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const isArrayTable = trimmed.startsWith('[[');
  const startOffset = isArrayTable ? 2 : 1;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let closeIdx = -1;
  for (let i = startOffset; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === ']') {
      if (isArrayTable) {
        if (trimmed[i + 1] === ']') {
          closeIdx = i;
          break;
        }
        return null;
      }
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;
  const trailing = trimmed.slice(closeIdx + (isArrayTable ? 2 : 1)).trim();
  if (trailing && !trailing.startsWith('#')) return null;
  return parseTomlHeaderSegments(trimmed.slice(startOffset, closeIdx));
}

function updateMultilineState(
  line: string,
  state: 'none' | 'double' | 'single',
): 'none' | 'double' | 'single' {
  let current = state;
  let i = 0;
  let inSingleLineDouble = false;
  let inSingleLineSingle = false;
  while (i < line.length) {
    if (current === 'double') {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.slice(i, i + 3) === '"""') {
        current = 'none';
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (current === 'single') {
      if (line.slice(i, i + 3) === "'''") {
        current = 'none';
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (inSingleLineDouble) {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line[i] === '"') inSingleLineDouble = false;
      i++;
      continue;
    }
    if (inSingleLineSingle) {
      if (line[i] === "'") inSingleLineSingle = false;
      i++;
      continue;
    }
    if (line[i] === '#') break;
    if (line.slice(i, i + 3) === '"""') {
      current = 'double';
      i += 3;
      continue;
    }
    if (line.slice(i, i + 3) === "'''") {
      current = 'single';
      i += 3;
      continue;
    }
    if (line[i] === '"') inSingleLineDouble = true;
    else if (line[i] === "'") inSingleLineSingle = true;
    i++;
  }
  return current;
}

interface TomlSection {
  header: string[] | null;
  startLine: number;
  endLine: number; // exclusive
}

function scanTomlSections(lines: readonly string[]): TomlSection[] {
  const sections: TomlSection[] = [];
  let current: TomlSection = { header: null, startLine: 0, endLine: lines.length };
  let mlState: 'none' | 'double' | 'single' = 'none';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (mlState === 'none') {
      const header = parseTableHeaderLine(line);
      if (header) {
        current.endLine = i;
        if (current.endLine > current.startLine || current.header !== null) {
          sections.push(current);
        }
        current = { header, startLine: i, endLine: lines.length };
        continue;
      }
    }
    mlState = updateMultilineState(line, mlState);
  }
  if (current.endLine > current.startLine || current.header !== null) {
    sections.push(current);
  }
  return sections;
}

function isMcpServerSection(header: string[] | null, serverKey: string): boolean {
  return Boolean(
    header && header.length >= 2 && header[0] === 'mcp_servers' && header[1] === serverKey,
  );
}

export function editTomlMcpFile(
  currentText: string | null,
  mutations: ReadonlyArray<{ key: string; block: string | null }>,
): { nextText: string; entries: TomlRollbackEntry[] } {
  const existingServers = parseTomlMcpServers(currentText);
  let text = currentText !== null ? normalizeLineEndings(currentText) : '';
  const entries: TomlRollbackEntry[] = [];

  for (const mut of mutations) {
    const existedBefore = Object.hasOwn(existingServers, mut.key);
    const beforeParsed = existedBefore ? structuredClone(existingServers[mut.key]) : undefined;
    const rawLines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
    const sections = scanTomlSections(rawLines);
    const matching = sections.filter((s) => isMcpServerSection(s.header, mut.key));

    // Reject if the key exists in parsed TOML but has no dedicated [mcp_servers.<key>] table (e.g. inline table under [mcp_servers])
    if (existedBefore && matching.length === 0) {
      throw new PierError(
        'corrupt_config',
        `config.toml 中 mcp_servers.${mut.key} 使用内联/点分写法，无法安全按段替换，请转为标准 [mcp_servers.${mut.key}] 段落后再同步。`,
        409,
      );
    }

    // Preserve any trailing blank lines and leading comments belonging to the following section
    const trimManagedEnd = (sec: TomlSection): number => {
      let end = sec.endLine;
      while (end > sec.startLine + 1) {
        const trimmed = rawLines[end - 1].trim();
        if (trimmed === '' || trimmed.startsWith('#')) {
          end--;
        } else {
          break;
        }
      }
      return end;
    };

    const beforeRawBlocks = matching.map((s) =>
      rawLines.slice(s.startLine, trimManagedEnd(s)).join('\n').trimEnd(),
    );

    if (matching.length > 0) {
      const firstIdx = matching[0].startLine;
      const removeMask = new Set<number>();
      for (const sec of matching) {
        const managedEnd = trimManagedEnd(sec);
        for (let ln = sec.startLine; ln < managedEnd; ln++) removeMask.add(ln);
      }
      const rebuilt: string[] = [];
      let inserted = false;
      for (let ln = 0; ln < rawLines.length; ln++) {
        if (ln === firstIdx && !inserted) {
          inserted = true;
          if (mut.block !== null) {
            rebuilt.push(...mut.block.split('\n'));
          }
        }
        if (!removeMask.has(ln)) {
          const prevWasRemoved = ln > 0 && removeMask.has(ln - 1);
          if (
            mut.block === null &&
            prevWasRemoved &&
            rawLines[ln] === '' &&
            (rebuilt.length === 0 || rebuilt[rebuilt.length - 1] === '')
          ) {
            continue;
          }
          rebuilt.push(rawLines[ln]);
        }
      }
      if (mut.block === null) {
        while (rebuilt.length > 0 && rebuilt[0] === '') rebuilt.shift();
        while (rebuilt.length > 0 && rebuilt[rebuilt.length - 1] === '') rebuilt.pop();
      }
      text = rebuilt.length > 0 ? rebuilt.join('\n') + '\n' : '';
    } else if (mut.block !== null) {
      const trimmedEnd = text.replace(/\n+$/, '');
      text = trimmedEnd.length > 0 ? `${trimmedEnd}\n\n${mut.block}\n` : `${mut.block}\n`;
    }

    const afterServers = parseTomlMcpServers(text);
    const afterParsed = Object.hasOwn(afterServers, mut.key)
      ? structuredClone(afterServers[mut.key])
      : undefined;

    entries.push({
      key: mut.key,
      existedBefore,
      beforeParsed,
      afterParsed,
      beforeRawBlocks,
    });
  }

  return { nextText: text, entries };
}

export async function writeTomlMcpFile(
  allowedBaseDir: string,
  filePath: string,
  mutations: ReadonlyArray<{ key: string; block: string | null }>,
): Promise<TomlRollbackSnapshot> {
  const currentText = await safeReadFile(allowedBaseDir, filePath);
  const { nextText, entries } = editTomlMcpFile(currentText, mutations);
  if (nextText.trim() === '' && currentText === null) {
    await safeRemoveFile(allowedBaseDir, filePath);
  } else {
    await atomicWriteFile(allowedBaseDir, filePath, nextText);
  }
  return {
    kind: 'toml-codex',
    filePath,
    fileExistedBefore: currentText !== null,
    entries,
  };
}

export async function rollbackTomlMcpFile(
  allowedBaseDir: string,
  snapshot: TomlRollbackSnapshot,
): Promise<void> {
  const currentText = await safeReadFile(allowedBaseDir, snapshot.filePath);
  const currentServers = parseTomlMcpServers(currentText);

  for (const entry of snapshot.entries) {
    const currentVal = Object.hasOwn(currentServers, entry.key)
      ? currentServers[entry.key]
      : undefined;
    if (stableJson(currentVal) !== stableJson(entry.afterParsed)) {
      throw new PierError(
        'rollback_conflict',
        `Codex 配置 ${snapshot.filePath} 中的受管段落 [mcp_servers.${entry.key}] 在应用后被手工修改，已拒绝覆盖回滚。`,
        409,
      );
    }
  }

  const restoreMutations = snapshot.entries.map((entry) => ({
    key: entry.key,
    block:
      entry.existedBefore && entry.beforeRawBlocks.length > 0
        ? entry.beforeRawBlocks.join('\n\n')
        : null,
  }));

  const { nextText } = editTomlMcpFile(currentText, restoreMutations);
  if (!snapshot.fileExistedBefore && nextText.trim() === '') {
    await safeRemoveFile(allowedBaseDir, snapshot.filePath);
    return;
  }
  await atomicWriteFile(allowedBaseDir, snapshot.filePath, nextText);
}
