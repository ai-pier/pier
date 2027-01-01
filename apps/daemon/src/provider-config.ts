import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { dirname } from 'node:path';
import {
  agentIdPattern,
  nativeProviderId,
  normalizeProviderCapabilities,
  normalizeTrustDomain,
  PierError,
  providerIdPattern,
  providerRemoteCompactionModes,
  providerWireApis,
  trustDomains,
  type Agent,
  type ProviderCapabilities,
  type ProviderDefaults,
  type ProviderProfile,
  type ProviderRemoteCompactionMode,
  type ProviderWireApi,
  type TrustDomain,
  type UpsertProviderInput,
} from '@ai-pier/core';

export interface StoredProvider {
  id: string;
  label: string;
  wireApi: ProviderWireApi;
  baseUrl: string;
  defaultModel?: string;
  models?: string[];
  publicHeaders?: Record<string, string>;
  apiKeyEnv?: string;
  apiKey?: string;
  agents?: Agent[];
  capabilities?: ProviderCapabilities;
  trustDomain?: TrustDomain;
  modelTiers?: ProviderProfile['modelTiers'];
}

export const envNamePattern = /^[A-Z_][A-Z0-9_]{1,127}$/;
const secretHeaderPattern = /authorization|cookie|token|(?:^|-)api-key(?:$|-)|secret/i;

export function validateBaseUrl(raw: string): string {
  const value = raw.trim();
  if (!value || /[\x00-\x1f\x7f]/.test(value))
    throw new PierError('invalid_provider', '代理地址格式无效。', 400);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PierError('invalid_provider', '代理地址必须是有效的 http(s) URL。', 400);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new PierError(
      'invalid_provider',
      '代理地址仅支持 http/https，且不可在 URL 中嵌入账号密码。',
      400,
    );
  return value.replace(/\/+$/, '');
}

export function validateHeaders(
  input: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!input) return undefined;
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(input)) {
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
    } catch {
      throw new PierError('invalid_provider', '自定义请求头名称或值无效。', 400);
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) throw new PierError('invalid_provider', '存在重复的请求头名称。', 400);
    if (secretHeaderPattern.test(name))
      throw new PierError(
        'invalid_provider',
        '敏感凭据请使用 API Key 或环境变量配置，不要写入 publicHeaders。',
        400,
      );
    seen.add(lower);
    out[name] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalizeProvider(
  input: UpsertProviderInput,
  existing?: StoredProvider,
): StoredProvider {
  const id = input.id.trim().toLowerCase();
  if (!providerIdPattern.test(id) || id === nativeProviderId)
    throw new PierError(
      'invalid_provider',
      '通道 ID 须为小写字母/数字/连字符（不可使用 native）。',
      400,
    );
  const label = input.label.trim();
  if (!label || label.length > 80)
    throw new PierError('invalid_provider', '通道名称不能为空且不超过 80 字。', 400);
  if (!providerWireApis.includes(input.wireApi))
    throw new PierError('invalid_provider', '不支持的协议类型。', 400);
  const baseUrl = validateBaseUrl(input.baseUrl);
  const defaultModel = input.defaultModel?.trim() || undefined;
  if (defaultModel && (defaultModel.length > 128 || /[\x00-\x1f\x7f]/.test(defaultModel)))
    throw new PierError('invalid_provider', '默认模型名称无效。', 400);
  const models = input.models
    ?.map((m) => m.trim())
    .filter((m) => m.length > 0 && m.length <= 128 && !/[\x00-\x1f\x7f]/.test(m));
  const uniqueModels = models?.length ? [...new Set(models)] : undefined;
  const publicHeaders = validateHeaders(input.publicHeaders);
  const apiKeyEnv = input.apiKeyEnv?.trim() || undefined;
  if (apiKeyEnv && !envNamePattern.test(apiKeyEnv))
    throw new PierError('invalid_provider', '环境变量名必须为大写字母、数字或下划线。', 400);
  let apiKey: string | undefined;
  if (input.apiKey !== undefined) {
    const trimmed = input.apiKey.trim();
    if (trimmed && /[\x00-\x1f\x7f]/.test(trimmed))
      throw new PierError('invalid_provider', 'API Key 包含非法控制字符。', 400);
    apiKey = trimmed || undefined;
  } else if (!apiKeyEnv) {
    // Preserve existing stored key when editing metadata without re-entering secret.
    apiKey = existing?.apiKey;
  }
  const agents = input.agents?.length
    ? [...new Set(input.agents.filter((a) => agentIdPattern.test(a)))]
    : undefined;
  const capabilities =
    input.capabilities === undefined
      ? existing?.capabilities
      : normalizeProviderCapabilities(input.capabilities);
  const trustDomain =
    input.trustDomain === undefined
      ? existing?.trustDomain
      : normalizeTrustDomain(input.trustDomain);
  return {
    id,
    label,
    wireApi: input.wireApi,
    baseUrl,
    ...(defaultModel && { defaultModel }),
    ...(uniqueModels && { models: uniqueModels }),
    ...(publicHeaders && { publicHeaders }),
    ...(apiKeyEnv && { apiKeyEnv }),
    ...(apiKey && { apiKey }),
    ...(agents?.length && { agents }),
    ...(capabilities && { capabilities }),
    ...(trustDomain && { trustDomain }),
  };
}

/**
 * Forward-compatible disk reader for persisted `providers.json` capabilities:
 * extracts only keys/values recognized by this version so newer capability
 * fields or downgrade rollbacks never discard the stored provider record.
 */
function readCompatibleStoredCapabilities(raw: unknown): ProviderCapabilities | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const remoteCompaction =
    Object.hasOwn(record, 'remoteCompaction') &&
    typeof record.remoteCompaction === 'string' &&
    (providerRemoteCompactionModes as readonly string[]).includes(record.remoteCompaction)
      ? (record.remoteCompaction as ProviderRemoteCompactionMode)
      : undefined;
  if (remoteCompaction === undefined) return undefined;
  return Object.freeze({ remoteCompaction });
}

function readCompatibleStoredTrustDomain(raw: unknown): TrustDomain | undefined {
  if (typeof raw === 'string' && (trustDomains as readonly string[]).includes(raw)) {
    return raw as TrustDomain;
  }
  return undefined;
}

export function readStoredProviders(file: string): StoredProvider[] {
  if (!existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const entries: StoredProvider[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    try {
      const record = item as Record<string, unknown>;
      const compatibleCapabilities = readCompatibleStoredCapabilities(record.capabilities);
      const compatibleTrustDomain = readCompatibleStoredTrustDomain(record.trustDomain);
      const { capabilities: _rawCapabilities, trustDomain: _rawTrustDomain, ...rest } = record;
      entries.push(
        normalizeProvider({
          ...(rest as unknown as UpsertProviderInput),
          ...(compatibleCapabilities && { capabilities: compatibleCapabilities }),
          ...(compatibleTrustDomain && { trustDomain: compatibleTrustDomain }),
        }),
      );
    } catch {
      // Ignore malformed hand-edited records so valid gateways keep working.
    }
  }
  return entries;
}

export function writeStoredProviders(file: string, entries: StoredProvider[]) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  writeFileSync(temp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(temp, 0o600);
  renameSync(temp, file);
}

export function readRawProviderDefaults(defaultsFile: string): ProviderDefaults {
  if (!existsSync(defaultsFile)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(defaultsFile, 'utf8'));
  } catch {
    return {};
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: ProviderDefaults = {};
  for (const wireApi of providerWireApis) {
    const value = (raw as Record<string, unknown>)[wireApi];
    if (typeof value !== 'string') continue;
    const id = value.trim().toLowerCase();
    if (providerIdPattern.test(id) && id !== nativeProviderId) {
      out[wireApi] = id;
    }
  }
  return out;
}

export function writeProviderDefaults(defaultsFile: string, defaults: ProviderDefaults) {
  mkdirSync(dirname(defaultsFile), { recursive: true, mode: 0o700 });
  const temp = defaultsFile + '.' + randomBytes(6).toString('hex') + '.tmp';
  writeFileSync(temp, JSON.stringify(defaults, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(temp, 0o600);
  renameSync(temp, defaultsFile);
}
