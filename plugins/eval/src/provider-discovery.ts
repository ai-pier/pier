import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderProfile } from '@ai-pier/core';
import type { EvalHarness, PricingCatalog, PricingEntry } from './model.ts';

export interface DiscoveredProvider {
  id: string;
  name: string;
  protocol: 'openai-responses' | 'anthropic-messages' | 'generic';
  baseUrl?: string;
  defaultHarness: EvalHarness;
  models: string[];
  source: 'host' | 'providers-file';
}

/**
 * Runtime-only credentials loaded directly from local providers.json (or env reference).
 * NEVER persisted to SQLite, NEVER returned via HTTP API, and NEVER logged.
 */
export interface ProviderRuntimeSecret {
  baseUrl?: string;
  apiKey?: string;
  protocol?: DiscoveredProvider['protocol'];
}

interface RawProviderEntry {
  id?: string;
  name?: string;
  protocol?: string;
  apiFormat?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  models?: Array<string | { id?: string }>;
}

interface RawProvidersFile {
  providers?: RawProviderEntry[];
}

function inferProtocol(raw: string | undefined): DiscoveredProvider['protocol'] {
  const lower = (raw ?? '').toLowerCase();
  if (lower.includes('anthropic') || lower.includes('claude') || lower.includes('messages')) {
    return 'anthropic-messages';
  }
  if (lower.includes('openai') || lower.includes('responses') || lower.includes('codex')) {
    return 'openai-responses';
  }
  return 'generic';
}

function inferHarness(protocol: DiscoveredProvider['protocol']): EvalHarness {
  if (protocol === 'anthropic-messages') return 'claude';
  if (protocol === 'openai-responses') return 'codex';
  return 'generic';
}

function extractModels(raw: Array<string | { id?: string }> | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim());
    else if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
      out.push(item.id.trim());
    }
  }
  return Array.from(new Set(out));
}

function readRawProvidersFile(filePath: string): RawProviderEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as RawProvidersFile;
    return Array.isArray(parsed.providers) ? parsed.providers : [];
  } catch {
    return [];
  }
}

export function discoverProviders(options: {
  stateDir: string;
  providersFile?: string;
  hostProviders?: readonly ProviderProfile[];
}): DiscoveredProvider[] {
  const byId = new Map<string, DiscoveredProvider>();

  for (const profile of options.hostProviders ?? []) {
    const rec = profile as unknown as RawProviderEntry;
    if (!rec.id) continue;
    const protocol = inferProtocol(rec.protocol ?? rec.apiFormat);
    byId.set(rec.id, {
      id: rec.id,
      name: rec.name ?? rec.id,
      protocol,
      baseUrl: rec.baseUrl,
      defaultHarness: inferHarness(protocol),
      models: extractModels(rec.models),
      source: 'host',
    });
  }

  const filePath = options.providersFile ?? join(options.stateDir, 'providers.json');
  for (const item of readRawProvidersFile(filePath)) {
    if (!item.id) continue;
    const protocol = inferProtocol(item.protocol ?? item.apiFormat);
    const existing = byId.get(item.id);
    if (existing) {
      if (!existing.baseUrl && item.baseUrl) existing.baseUrl = item.baseUrl;
      continue;
    }
    byId.set(item.id, {
      id: item.id,
      name: item.name ?? item.id,
      protocol,
      baseUrl: item.baseUrl,
      defaultHarness: inferHarness(protocol),
      models: extractModels(item.models),
      source: 'providers-file',
    });
  }

  return Array.from(byId.values());
}

/**
 * Resolve sensitive API key and baseUrl from local providers.json for live runs only.
 * Supports both `apiKeyEnv` (preferred) and direct `apiKey` in 0600 providers.json.
 */
export function resolveProviderRuntimeSecrets(options: {
  stateDir: string;
  providersFile?: string;
  hostProviders?: readonly ProviderProfile[];
  env?: NodeJS.ProcessEnv;
}): Map<string, ProviderRuntimeSecret> {
  const env = options.env ?? process.env;
  const secrets = new Map<string, ProviderRuntimeSecret>();

  for (const profile of options.hostProviders ?? []) {
    const rec = profile as unknown as RawProviderEntry;
    if (!rec.id) continue;
    secrets.set(rec.id, {
      baseUrl: rec.baseUrl,
      protocol: inferProtocol(rec.protocol ?? rec.apiFormat),
    });
  }

  const filePath = options.providersFile ?? join(options.stateDir, 'providers.json');
  for (const item of readRawProvidersFile(filePath)) {
    if (!item.id) continue;
    const fromEnv = item.apiKeyEnv ? env[item.apiKeyEnv] : undefined;
    const apiKey = (fromEnv && fromEnv.trim()) || (item.apiKey && item.apiKey.trim()) || undefined;
    const prev = secrets.get(item.id);
    secrets.set(item.id, {
      baseUrl: item.baseUrl ?? prev?.baseUrl,
      apiKey,
      protocol: inferProtocol(item.protocol ?? item.apiFormat ?? prev?.protocol),
    });
  }

  return secrets;
}

export function matchPricingEntry(
  catalog: PricingCatalog | null | undefined,
  model: string,
): PricingEntry | null {
  if (!catalog) return null;
  const lower = model.toLowerCase();
  for (const entry of catalog.entries) {
    const pat = entry.modelPattern.toLowerCase();
    if (pat === lower || lower.includes(pat)) {
      return entry;
    }
  }
  return null;
}

export function computeUnitSuccessCostIndex(options: {
  totalTokens: number;
  passedUnits: number;
  multiplier: number | null;
}): number | null {
  if (options.multiplier === null || options.passedUnits <= 0 || options.totalTokens <= 0) {
    return null;
  }
  const index = ((options.totalTokens / 1_000_000) * options.multiplier) / options.passedUnits;
  return Number(index.toFixed(4));
}
