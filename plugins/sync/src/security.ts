import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PierError } from '@ai-pier/core';
import {
  envVarNamePattern,
  envVarRefPattern,
  type McpPayload,
  type MemoryPayload,
  type RulePayload,
  type SkillPayload,
  type SyncAssetKind,
  type SyncAssetPayload,
} from './model.ts';

export interface SecretFinding {
  field: string;
  reason: string;
}

const SENSITIVE_KEY_PATTERN =
  /(?:^|[_-])(key|token|secret|password|passwd|pwd|credential|cred|auth|authorization|cookie|private|bearer|pat|jwt|cert|dsn|api[_-]?key|access[_-]?token)(?:$|[_-])/i;

const SENSITIVE_HEADER_PATTERN =
  /^(authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-access-token|cookie|set-cookie|.*(?:secret|token|key|password|credential|auth).*)$/i;

const SENSITIVE_QUERY_PARAM_PATTERN =
  /^(token|key|api_key|apikey|secret|password|passwd|auth|access_token|client_secret|sig|signature)$/i;

const SENSITIVE_ARG_FLAG_PATTERN =
  /^--?(?:[a-z0-9._-]+[-_])?(?:password|passwd|pwd|pass|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|passphrase|credential|credentials|auth[-_]?token|bearer[-_]?token)$/i;

const AUTH_HEADER_ENV_REF_PATTERN = /^(?:(?:Bearer|Basic|Token)\s+)?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

const KNOWN_SECRET_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  {
    name: 'private_key_block',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
  { name: 'openai_or_anthropic_key', regex: /\bsk-(?:proj-|ant-[a-z0-9-]+-)?[A-Za-z0-9_-]{16,}\b/ },
  { name: 'stripe_key', regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  {
    name: 'github_token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  { name: 'gitlab_token', regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'slack_token', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { name: 'aws_access_key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  {
    name: 'jwt_token',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    name: 'literal_bearer_token',
    regex: /\bBearer\s+(?!\$\{[A-Za-z_][A-Za-z0-9_]*\})[A-Za-z0-9._~+/=-]{12,}\b/,
  },
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_PATH_OR_URL_PATTERN =
  /^(?:https?:\/\/|\/|\.\/|\$HOME\/|\$\{HOME\}\/|~\/|--?[a-z0-9_-]+=(?:\$HOME\/|\$\{HOME\}\/|~\/|\/|\.\/))/i;

function shannonEntropy(input: string): number {
  if (!input.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of input) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / input.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function charClassCount(input: string): number {
  let classes = 0;
  if (/[a-z]/.test(input)) classes++;
  if (/[A-Z]/.test(input)) classes++;
  if (/[0-9]/.test(input)) classes++;
  if (/[^a-zA-Z0-9]/.test(input)) classes++;
  return classes;
}

export function isHighEntropySecret(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 24 || /\s/.test(trimmed)) return false;
  if (envVarRefPattern.test(trimmed)) return false;
  if (UUID_PATTERN.test(trimmed)) return false;
  if (SAFE_PATH_OR_URL_PATTERN.test(trimmed)) return false;
  if (charClassCount(trimmed) < 3) return false;
  return shannonEntropy(trimmed) >= 3.8;
}

export function detectKnownSecretPattern(text: string): string | undefined {
  for (const { name, regex } of KNOWN_SECRET_PATTERNS) {
    if (regex.test(text)) return name;
  }
  return undefined;
}

function scanUrlForSecrets(urlStr: string, field: string, findings: SecretFinding[]) {
  const known = detectKnownSecretPattern(urlStr);
  if (known) {
    findings.push({ field, reason: `detected ${known}; use \${ENV_VAR} instead of plaintext` });
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    findings.push({ field, reason: 'invalid MCP server URL' });
    return;
  }
  if (parsed.username || parsed.password) {
    findings.push({ field, reason: 'URL embedded credentials are forbidden' });
  }
  for (const [param, val] of parsed.searchParams.entries()) {
    if (SENSITIVE_QUERY_PARAM_PATTERN.test(param) && !envVarRefPattern.test(val)) {
      findings.push({
        field: `${field}?${param}`,
        reason: 'sensitive query parameter must not contain plaintext credential',
      });
    } else if (detectKnownSecretPattern(val) || isHighEntropySecret(val)) {
      findings.push({
        field: `${field}?${param}`,
        reason: 'high-entropy or known secret detected in URL query parameter',
      });
    }
  }
}

function scanMcpPayload(payload: McpPayload, findings: SecretFinding[]) {
  if (payload.transport === 'stdio') {
    const cmdKnown = detectKnownSecretPattern(payload.command);
    if (cmdKnown) findings.push({ field: 'mcp.command', reason: `detected ${cmdKnown}` });
    const args = payload.args ?? [];
    for (let idx = 0; idx < args.length; idx++) {
      const arg = args[idx]!;
      const trimmedArg = arg.trim();
      const flagValMatch = /^(--?[a-z0-9._-]+)=(.*)$/i.exec(trimmedArg);
      if (flagValMatch) {
        const flagName = flagValMatch[1]!;
        const flagValue = flagValMatch[2]!.trim();
        if (SENSITIVE_ARG_FLAG_PATTERN.test(flagName)) {
          if (!envVarRefPattern.test(flagValue) && !AUTH_HEADER_ENV_REF_PATTERN.test(flagValue)) {
            findings.push({
              field: `mcp.args[${idx}]`,
              reason: `sensitive CLI argument ${flagName} must use \${ENV_VAR} instead of plaintext`,
            });
          }
          continue;
        }
      } else if (SENSITIVE_ARG_FLAG_PATTERN.test(trimmedArg)) {
        const nextArg = args[idx + 1];
        if (nextArg !== undefined) {
          const nextTrimmed = nextArg.trim();
          const looksLikeLongFlag = /^--[a-z][a-z0-9._-]*$/i.test(nextTrimmed);
          if (!looksLikeLongFlag) {
            if (
              !envVarRefPattern.test(nextTrimmed) &&
              !AUTH_HEADER_ENV_REF_PATTERN.test(nextTrimmed)
            ) {
              findings.push({
                field: `mcp.args[${idx + 1}]`,
                reason: `sensitive CLI argument ${trimmedArg} must use \${ENV_VAR} instead of plaintext`,
              });
            }
            idx += 1;
            continue;
          }
        }
      }
      const urlCandidate = flagValMatch ? flagValMatch[2]!.trim() : trimmedArg;
      if (/^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i.test(urlCandidate)) {
        findings.push({
          field: `mcp.args[${idx}]`,
          reason: 'URL embedded credentials in args are forbidden',
        });
        continue;
      }
      if (/^https?:\/\//i.test(urlCandidate)) {
        scanUrlForSecrets(urlCandidate, `mcp.args[${idx}]`, findings);
        continue;
      }
      const known = detectKnownSecretPattern(arg);
      if (known) {
        findings.push({ field: `mcp.args[${idx}]`, reason: `detected ${known}` });
      } else if (isHighEntropySecret(arg)) {
        findings.push({
          field: `mcp.args[${idx}]`,
          reason: 'high-entropy secret detected in args; use ${ENV_VAR}',
        });
      }
    }
    for (const [envKey, envVal] of Object.entries(payload.env ?? {})) {
      if (SENSITIVE_KEY_PATTERN.test(envKey)) {
        if (!envVarRefPattern.test(envVal)) {
          findings.push({
            field: `mcp.env.${envKey}`,
            reason: 'sensitive env var must use ${ENV_VAR} reference',
          });
        }
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i.test(envVal.trim())) {
        findings.push({
          field: `mcp.env.${envKey}`,
          reason: 'URL embedded credentials in env var are forbidden; use ${ENV_VAR}',
        });
        continue;
      }
      if (/^https?:\/\//i.test(envVal.trim())) {
        scanUrlForSecrets(envVal.trim(), `mcp.env.${envKey}`, findings);
        continue;
      }
      const known = detectKnownSecretPattern(envVal);
      if (known) {
        findings.push({ field: `mcp.env.${envKey}`, reason: `detected ${known}; use \${ENV_VAR}` });
      } else if (isHighEntropySecret(envVal)) {
        findings.push({
          field: `mcp.env.${envKey}`,
          reason: 'high-entropy secret detected; use ${ENV_VAR}',
        });
      }
    }
    return;
  }

  scanUrlForSecrets(payload.url, 'mcp.url', findings);
  if (payload.bearerTokenEnvVar !== undefined) {
    if (!envVarNamePattern.test(payload.bearerTokenEnvVar)) {
      findings.push({
        field: 'mcp.bearerTokenEnvVar',
        reason: 'bearerTokenEnvVar must be an environment variable name (e.g. MY_API_TOKEN)',
      });
    } else if (
      detectKnownSecretPattern(payload.bearerTokenEnvVar) ||
      isHighEntropySecret(payload.bearerTokenEnvVar)
    ) {
      findings.push({
        field: 'mcp.bearerTokenEnvVar',
        reason:
          'bearerTokenEnvVar looks like a literal secret instead of an environment variable name',
      });
    }
  }
  for (const [headerName, headerVal] of Object.entries(payload.headers ?? {})) {
    if (SENSITIVE_HEADER_PATTERN.test(headerName)) {
      if (!AUTH_HEADER_ENV_REF_PATTERN.test(headerVal.trim())) {
        findings.push({
          field: `mcp.headers.${headerName}`,
          reason: 'auth/sensitive header must use ${ENV_VAR} reference (e.g. Bearer ${TOKEN})',
        });
      }
      continue;
    }
    const known = detectKnownSecretPattern(headerVal);
    if (known) {
      findings.push({
        field: `mcp.headers.${headerName}`,
        reason: `detected ${known}; use \${ENV_VAR}`,
      });
    } else if (isHighEntropySecret(headerVal)) {
      findings.push({
        field: `mcp.headers.${headerName}`,
        reason: 'high-entropy secret detected in header; use ${ENV_VAR}',
      });
    }
  }
}

export function scanAssetForSecrets(
  kind: SyncAssetKind,
  payload: SyncAssetPayload,
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  if (kind === 'mcp') {
    scanMcpPayload(payload as McpPayload, findings);
    return findings;
  }
  if (kind === 'memory' || kind === 'rule') {
    const text = (payload as MemoryPayload | RulePayload).content;
    const known = detectKnownSecretPattern(text);
    if (known) {
      findings.push({
        field: `${kind}.content`,
        reason: `detected ${known}; secrets are forbidden`,
      });
    }
    return findings;
  }
  const skill = payload as SkillPayload;
  for (const file of skill.files) {
    const known = detectKnownSecretPattern(file.content);
    if (known) {
      findings.push({
        field: `skill.files[${file.path}]`,
        reason: `detected ${known}; secrets are forbidden`,
      });
    }
  }
  return findings;
}

export function assertNoSecrets(kind: SyncAssetKind, payload: SyncAssetPayload): void {
  const findings = scanAssetForSecrets(kind, payload);
  if (findings.length > 0) {
    const detail = findings.map((f) => `${f.field}: ${f.reason}`).join('; ');
    throw new PierError(
      'secret_rejected',
      `检测到明文密钥或未引用凭据，已拒绝保存或同步（${detail}）。`,
      400,
    );
  }
}

export function redactSecretsFromText(text: string): string {
  let out = text;
  for (const { regex } of KNOWN_SECRET_PATTERNS) {
    const flags = regex.flags.includes('g') ? regex.flags : regex.flags + 'g';
    out = out.replace(new RegExp(regex.source, flags), '[REDACTED]');
  }
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');
  return out;
}

export function assertSafeRelativePath(relPath: string): string {
  if (!relPath || typeof relPath !== 'string') {
    throw new PierError('path_traversal', '相对路径不能为空。', 400);
  }
  if (relPath.includes('\0') || relPath.includes('\\') || isAbsolute(relPath)) {
    throw new PierError('path_traversal', `非法相对路径：${relPath}`, 400);
  }
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new PierError('path_traversal', `路径越界或包含非法段：${relPath}`, 400);
    }
  }
  return segments.join('/');
}

async function deepestExistingRealpath(
  dirPath: string,
): Promise<{ existing: string; rest: string[] }> {
  let current = resolve(dirPath);
  const rest: string[] = [];
  while (true) {
    try {
      const real = await realpath(current);
      return { existing: real, rest: rest.reverse() };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = dirname(current);
      if (parent === current) return { existing: current, rest: rest.reverse() };
      rest.push(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      current = parent;
    }
  }
}

/**
 * Ensures `targetPath` is strictly inside `allowedBaseDir` and contains NO symlinks
 * anywhere under `allowedBaseDir` (including dangling symlinks on the target file itself).
 */
export async function assertNoSymlinkEscape(
  allowedBaseDir: string,
  targetPath: string,
): Promise<string> {
  const absBase = resolve(allowedBaseDir);
  const absTarget = resolve(targetPath);
  const rel = relative(absBase, absTarget);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new PierError('path_traversal', `目标路径超出允许根目录范围：${targetPath}`, 400);
  }

  // Check if allowedBaseDir itself or targetPath's ancestors inside allowedBaseDir have symlinks.
  const baseInfo = await deepestExistingRealpath(absBase);
  const canonicalBase = baseInfo.rest.length
    ? join(baseInfo.existing, ...baseInfo.rest)
    : baseInfo.existing;

  // Walk every component from absBase down to absTarget using lstat (catches dangling symlinks too!)
  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  let cursor = absBase;
  try {
    const baseStat = await lstat(absBase);
    if (baseStat.isSymbolicLink()) {
      throw new PierError('symlink_escape', `受管根目录不得为软链接：${absBase}`, 400);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  for (const segment of segments) {
    cursor = join(cursor, segment);
    try {
      const st = await lstat(cursor);
      if (st.isSymbolicLink()) {
        throw new PierError('symlink_escape', `检测到软链接逃逸风险，已拒绝操作：${cursor}`, 400);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      break;
    }
  }

  // Final check if target exists via realpath
  try {
    const realTarget = await realpath(absTarget);
    const realRel = relative(canonicalBase, realTarget);
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new PierError('symlink_escape', `解析后真实路径逃逸根目录：${targetPath}`, 400);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  return absTarget;
}
