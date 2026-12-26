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

interface RawProvidersFile {
  providers?: Array<{
    id?: string;
    name?: string;
    protocol?: string;
    apiFormat?: string;
    baseUrl?: string;
    models?: Array<string | { id?: string }>;
  }>;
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

export function discoverProviders(options: {
  stateDir: string;
  providersFile?: string;
  hostProviders?: readonly ProviderProfile[];
}): DiscoveredProvider[] {
  const byId = new Map<string, DiscoveredProvider>();

  for (const profile of options.hostProviders ?? []) {
    const rec = profile as unknown as {
      id?: string;
      name?: string;
      protocol?: string;
      apiFormat?: string;
      baseUrl?: string;
      models?: Array<string | { id?: string }>;
    };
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
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as RawProvidersFile;
      for (const item of parsed.providers ?? []) {
        if (!item.id || byId.has(item.id)) continue;
        const protocol = inferProtocol(item.protocol ?? item.apiFormat);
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
    } catch {
      // Malformed providers.json should not crash read-only discovery; keep host list intact.
    }
  }

  return Array.from(byId.values());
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
