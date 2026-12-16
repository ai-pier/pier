import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { ProviderProfile } from '@ai-pier/core';
import type { UsageChannelKind } from './model.ts';

export interface ResolvedChannel {
  channelId: string;
  channelKind: UsageChannelKind;
  wireApi?: string;
  endpointHost?: string;
}

const NATIVE_MODEL_PROVIDERS = new Set([
  '',
  'openai',
  'codex',
  'anthropic',
  'claude',
  'native',
  'default',
]);

const CLAUDE_NATIVE_MODEL_RE = /^(?:(?:anthropic|claude)[/:])?(?:claude-|sonnet|opus|haiku)/i;
const CODEX_NATIVE_MODEL_RE = /^(?:openai[/:])?(?:gpt-|o[134](?:-|$)|codex-|chatgpt-)/i;
const EXTERNAL_MODEL_HINTS_RE =
  /(?:deepseek|qwen|kimi|moonshot|glm-|minimax|llama|mistral|mixtral|yi-|baichuan|step-|hunyuan|spark|ernie|grok|nova-|command-r)/i;

/** Extract strictly `hostname[:port]` from a provider baseUrl (zero path, query, or auth). */
export function extractEndpointHost(baseUrl?: string): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const parsed = new URL(baseUrl);
    return parsed.host || undefined;
  } catch {
    return undefined;
  }
}

/** Normalize raw model identifier into a canonical cross-channel model name while preserving major/minor version. */
export function normalizeCanonicalModel(rawModel?: string): {
  rawModel: string;
  canonicalModel: string;
} {
  const raw = (rawModel ?? '').trim();
  if (!raw) return { rawModel: 'unknown', canonicalModel: 'unknown' };

  let name = raw;
  // Strip common gateway namespace prefixes (e.g. anthropic/, openai/, google/, bedrock/, vertex/)
  name = name.replace(/^(?:anthropic|openai|google|bedrock|vertex|azure|openrouter)\//i, '');
  // Strip Bedrock regional prefix (e.g. us.anthropic.claude-...)
  name = name.replace(/^(?:us|eu|ap)\.[a-z0-9-]+\./i, '');
  // Strip context / reasoning suffix tags like [1m], :thinking, :free
  name = name.replace(/\[[^\]]+\]$/i, '').replace(/:(?:thinking|free|exact|latest)$/i, '');
  // Strip Bedrock version suffix like -v1:0
  name = name.replace(/-v\d+:\d+$/i, '');
  // Strip trailing 8-digit release date stamps like -20250929 or -2026-01-15
  name = name.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, '');
  // Strip Gemini preview date suffix like -preview-05-06 or -exp-03-25
  name = name.replace(/-(?:preview|exp)-\d{2}-\d{2}$/i, '');
  // Normalize dot/dash in Claude versions like claude-sonnet-4.5 -> claude-sonnet-4-5
  if (/^claude-/i.test(name)) {
    name = name.replace(/(\d)\.(\d)/g, '$1-$2');
  }

  const canonical = name.trim().toLowerCase() || raw.toLowerCase();
  return { rawModel: raw, canonicalModel: canonical };
}

function providerToChannel(profile: ProviderProfile): ResolvedChannel {
  if (profile.mode === 'native' || profile.id === 'native') {
    return { channelId: 'native', channelKind: 'direct' };
  }
  return {
    channelId: `provider:${profile.id}`,
    channelKind: profile.source === 'extension' ? 'provider_extension' : 'provider_custom',
    ...(profile.wireApi && { wireApi: profile.wireApi }),
    ...(profile.baseUrl && { endpointHost: extractEndpointHost(profile.baseUrl) }),
  };
}

function inferExternalChannel(runtime: string, rawModel: string, canonicalModel: string): boolean {
  const model = canonicalModel || rawModel.toLowerCase();
  if (!model || model === 'unknown') return false;
  const rt = runtime.toLowerCase();

  if (rt === 'claude' || rt.startsWith('claude-')) {
    if (CLAUDE_NATIVE_MODEL_RE.test(rawModel) || CLAUDE_NATIVE_MODEL_RE.test(model)) return false;
    return true;
  }
  if (rt === 'codex' || rt.startsWith('codex-')) {
    if (CODEX_NATIVE_MODEL_RE.test(rawModel) || CODEX_NATIVE_MODEL_RE.test(model)) return false;
    return true;
  }
  if (rt === 'agy' || rt === 'agy-app') {
    // Agy natively routes Gemini / Claude / GPT models; only clearly third-party open-weight relays are inferred external.
    if (/^(?:gemini-|claude-|gpt-|o[134]|antigravity-)/i.test(model)) return false;
    return EXTERNAL_MODEL_HINTS_RE.test(model);
  }
  return false;
}

/**
 * 5D channel attribution priority chain:
 * 1. Codex `session_meta.model_provider` (upgraded to `provider:<id>` if present in ProviderStore)
 * 2. Pier `session.provider` binding (from host session catalog / session_providers)
 * 3. Model-family anti-misattribution heuristic (never attribute non-native models to `native`)
 */
export function resolveChannel(input: {
  runtime: string;
  rawModel: string;
  canonicalModel: string;
  codexModelProvider?: string;
  sessionProviderId?: string;
  providersById: ReadonlyMap<string, ProviderProfile>;
}): ResolvedChannel {
  const {
    runtime,
    rawModel,
    canonicalModel,
    codexModelProvider,
    sessionProviderId,
    providersById,
  } = input;

  // 1. Codex session_meta.model_provider
  if (codexModelProvider) {
    const mp = codexModelProvider.trim().toLowerCase();
    if (mp && !NATIVE_MODEL_PROVIDERS.has(mp)) {
      const matched = providersById.get(mp);
      if (matched) return providerToChannel(matched);
      return {
        channelId: `runtime_provider:${mp}`,
        channelKind: 'runtime_configured',
      };
    }
  }

  // 2. Pier session.provider binding
  if (sessionProviderId) {
    const pid = sessionProviderId.trim().toLowerCase();
    if (pid && pid !== 'native') {
      const matched = providersById.get(pid);
      if (matched) return providerToChannel(matched);
      return {
        channelId: `provider:${pid}`,
        channelKind: 'provider_custom',
      };
    }
  }

  // 3. Model-family anti-misattribution heuristic
  if (inferExternalChannel(runtime, rawModel, canonicalModel)) {
    return {
      channelId: 'external:inferred',
      channelKind: 'inferred',
    };
  }

  return {
    channelId: 'native',
    channelKind: 'direct',
  };
}

/** Sanitize a git remote URL to `host/owner/repo` without credentials or schemes. */
export function sanitizeGitRemoteUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;

  // SCP-like SSH syntax: git@github.com:org/repo.git
  const scp = /^(?:[^@\s/]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
  if (scp && !trimmed.includes('://')) {
    const host = scp[1].toLowerCase();
    const repoPath = scp[2]
      .replace(/^\/+/, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    if (host && repoPath) return `${host}/${repoPath}`;
    return undefined;
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const repoPath = parsed.pathname
      .replace(/^\/+/, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    if (host && repoPath) return `${host}/${repoPath}`;
  } catch {
    return undefined;
  }
  return undefined;
}

function readGitOriginUrl(gitDir: string): string | undefined {
  const configPath = join(gitDir, 'config');
  if (!existsSync(configPath)) return undefined;
  try {
    const text = readFileSync(configPath, 'utf8');
    let inOrigin = false;
    for (const line of text.split(/\r?\n/)) {
      const section = /^\s*\[([^\]]+)\]/.exec(line);
      if (section) {
        inOrigin = /^remote\s+"origin"$/i.test(section[1].trim());
        continue;
      }
      if (inOrigin) {
        const kv = /^\s*url\s*=\s*(.+)$/.exec(line);
        if (kv) return kv[1].trim();
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function locateGitDir(startDir: string): { gitDir: string; repoRoot: string } | undefined {
  let current = resolve(startDir);
  for (let depth = 0; depth < 12; depth++) {
    const dotGit = join(current, '.git');
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit);
        if (st.isDirectory()) return { gitDir: dotGit, repoRoot: current };
        if (st.isFile()) {
          const content = readFileSync(dotGit, 'utf8');
          const match = /^gitdir:\s*(.+)$/m.exec(content);
          if (match) {
            const target = resolve(current, match[1].trim());
            // Worktree gitdirs live inside `<common>/worktrees/<name>`; common config is two levels up.
            const common = join(target, 'commondir');
            if (existsSync(common)) {
              const relCommon = readFileSync(common, 'utf8').trim();
              return { gitDir: resolve(target, relCommon), repoRoot: current };
            }
            return { gitDir: target, repoRoot: current };
          }
        }
      } catch {
        return undefined;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export class ProjectKeyResolver {
  private readonly cache = new Map<string, string>();

  resolve(cwd?: string, gitRepoUrl?: string): string {
    if (gitRepoUrl) {
      const sanitized = sanitizeGitRemoteUrl(gitRepoUrl);
      if (sanitized) return sanitized;
    }
    const trimmed = cwd?.trim();
    if (!trimmed) return 'unknown';
    const cached = this.cache.get(trimmed);
    if (cached !== undefined) return cached;

    let result = 'unknown';
    if (existsSync(trimmed)) {
      const located = locateGitDir(trimmed);
      if (located) {
        const origin = readGitOriginUrl(located.gitDir);
        const sanitized = origin ? sanitizeGitRemoteUrl(origin) : undefined;
        result = sanitized || `local/${basename(located.repoRoot) || 'repo'}`;
      } else {
        const base = basename(trimmed);
        result = base ? `dir/${base}` : 'unknown';
      }
    } else {
      const normalized = trimmed.replace(/[\\/]+$/, '');
      const base = normalized.split(/[\\/]/).filter(Boolean).at(-1);
      result = base ? `dir/${base}` : 'unknown';
    }
    this.cache.set(trimmed, result);
    return result;
  }
}

export function formatChannelLabel(
  channelId: string,
  providersById?: ReadonlyMap<string, ProviderProfile>,
): string {
  if (channelId === 'native') return 'Native';
  if (channelId === 'external:inferred') return 'External (Inferred)';
  if (channelId.startsWith('provider:')) {
    const id = channelId.slice('provider:'.length);
    return providersById?.get(id)?.label ?? id;
  }
  if (channelId.startsWith('runtime_provider:')) {
    return channelId.slice('runtime_provider:'.length);
  }
  return channelId;
}
