// Fault-isolated runtime loading. Unlike loadRuntimes(), a single entry that
// cannot be imported, identified, created or validated is recorded as a
// RuntimeLoadFailure instead of aborting the whole daemon. The manifest itself
// is still parsed strictly: an invalid runtimes.json is a loud startup error.
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  agentIdPattern,
  normalizeSourceIssueSeverity,
  PierError,
  type SessionMcpProvider,
  type SessionProviderResolver,
  type SourceIssue,
} from '@ai-pier/core';
import type { RuntimeContext } from '@ai-pier/core/runtime';
import type { Binding } from '@ai-pier/core/service';
import {
  configSchema,
  importRuntimeExtension,
  resolveRuntimeIdentity,
  runtimesFile,
  type ResolvedRuntimeEntry,
  type RuntimeConfigEntry,
} from './runtimes.ts';

export type RuntimeLoadStage = 'import' | 'identity' | 'create' | 'validate';

export interface RuntimeLoadFailure {
  module: string;
  id?: string;
  label?: string;
  stage: RuntimeLoadStage;
  code?: string;
  error: string;
  hint: string;
}

export interface ResilientRuntimeLoad {
  bindings: Binding[];
  failures: RuntimeLoadFailure[];
}

export interface ResilientRuntimeResolution {
  entries: ResolvedRuntimeEntry[];
  failures: RuntimeLoadFailure[];
}

const adapterMethodNames = ['list', 'lookup', 'read', 'send'] as const;

export function runtimeFailureCode(error: unknown): string | undefined {
  return error instanceof PierError ? error.code : undefined;
}

export function runtimeFailureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Import-stage failures happen before a trusted identity exists. Derive a
// stable wire-safe agent id from the module path so the issue stays observable
// and survives repeated scans without touching the module.
export function syntheticRuntimeAgent(modulePath: string): string {
  const digest = createHash('sha256').update(modulePath).digest('hex').slice(0, 12);
  return 'rt-' + digest;
}

export function formatRuntimeRemediationHint(stage: RuntimeLoadStage): string {
  switch (stage) {
    case 'import':
      return '确认模块文件存在、路径为绝对路径且依赖已安装；修正 runtimes.json 后重启服务，或用 pier runtime remove 移除该条目。';
    case 'identity':
      return '检查扩展的协议版本与身份导出（id / identify / label）；修正配置后重启服务，或用 pier runtime remove 移除该条目。';
    case 'create':
      return '检查扩展依赖的可执行文件、配置目录与读写权限；按上方原因修正后重启服务，或用 pier runtime remove 移除该条目。';
    case 'validate':
      return '该扩展返回的适配器不符合 Pier Runtime v1 契约，请升级运行时扩展，或用 pier runtime remove 移除该条目。';
  }
}

function failure(
  module: string,
  stage: RuntimeLoadStage,
  error: unknown,
  identity?: { id: string; label: string },
): RuntimeLoadFailure {
  return {
    module,
    ...(identity?.id !== undefined && { id: identity.id }),
    ...(identity?.label !== undefined && { label: identity.label }),
    stage,
    ...(runtimeFailureCode(error) !== undefined && { code: runtimeFailureCode(error) }),
    error: runtimeFailureMessage(error),
    hint: formatRuntimeRemediationHint(stage),
  };
}

function readRuntimeConfig(state: string, env: NodeJS.ProcessEnv): Promise<RuntimeConfigEntry[]> {
  const file = runtimesFile(state, env);
  return readFile(file, 'utf8')
    .catch((error: NodeJS.ErrnoException) => {
      if (!env.PIER_RUNTIME_CONFIG && error.code === 'ENOENT') return '[]';
      throw error;
    })
    .then((config) => configSchema.parse(JSON.parse(config)));
}

function adapterMatches(binding: Binding, identityId: string): boolean {
  if (!binding.source || binding.adapter?.agent !== identityId) return false;
  return adapterMethodNames.every((name) => typeof binding.adapter?.[name] === 'function');
}

export async function resolveRuntimeEntriesResilient(
  state: string,
  env: NodeJS.ProcessEnv,
  options?: { bypassModuleCache?: boolean },
): Promise<ResilientRuntimeResolution> {
  const rawEntries = await readRuntimeConfig(state, env);
  const entries: ResolvedRuntimeEntry[] = [];
  const failures: RuntimeLoadFailure[] = [];
  const agentIds = new Set<string>();

  for (const entry of rawEntries) {
    let extension;
    try {
      let cacheBust: string | undefined;
      if (options?.bypassModuleCache) {
        const info = await stat(entry.module);
        cacheBust = `${info.mtimeMs}-${info.size}`;
      }
      extension = await importRuntimeExtension(entry.module, cacheBust);
    } catch (error) {
      failures.push(failure(entry.module, 'import', error));
      continue;
    }

    let identity: { id: string; label: string; trustDomain?: import('@ai-pier/core').TrustDomain };
    try {
      identity = resolveRuntimeIdentity(extension, entry.options);
    } catch (error) {
      failures.push(failure(entry.module, 'identity', error));
      continue;
    }

    if (agentIds.has(identity.id)) {
      const error = new Error('Duplicate runtime extension: ' + identity.id);
      failures.push({
        ...failure(entry.module, 'identity', error, identity),
        code: 'runtime_duplicate',
        hint:
          'runtimes.json 中存在两个解析为同一 ID 的条目；删除重复项后重启服务，或用 pier runtime remove ' +
          identity.id +
          ' 移除其中一个。',
      });
      continue;
    }

    entries.push({ ...entry, extension, identity });
    agentIds.add(identity.id);
  }

  return { entries, failures };
}

export async function loadRuntimeBindingsResilient(
  entries: readonly ResolvedRuntimeEntry[],
  state: string,
  env: NodeJS.ProcessEnv,
  sessionMcp: (identity: string) => SessionMcpProvider,
  sessionProviders?: (identity: string) => SessionProviderResolver,
  quotaScope?: RuntimeContext['quotaScope'],
  peekQuotaScope?: RuntimeContext['peekQuotaScope'],
): Promise<ResilientRuntimeLoad> {
  const bindings: Binding[] = [];
  const failures: RuntimeLoadFailure[] = [];

  for (const { module, identity, extension, options } of entries) {
    const runtimeStateDir = join(state, 'runtimes', identity.id);
    try {
      await mkdir(runtimeStateDir, { recursive: true, mode: 0o700 });
      await chmod(runtimeStateDir, 0o700).catch(() => {});
    } catch (error) {
      failures.push({
        ...failure(module, 'create', error, identity),
        code: 'runtime_state_unavailable',
      });
      continue;
    }

    let binding: Binding;
    try {
      binding = await extension.create({
        env: Object.freeze({ ...env }),
        stateDir: runtimeStateDir,
        options: Object.freeze(options ?? {}),
        sessionMcp: (source) => sessionMcp(identity.id + ':' + source),
        ...(quotaScope && {
          quotaScope: (source: string, accountIdentity?: string) =>
            quotaScope(identity.id + ':' + source, accountIdentity),
        }),
        ...(peekQuotaScope && {
          peekQuotaScope: (source: string, accountIdentity?: string) =>
            peekQuotaScope(identity.id + ':' + source, accountIdentity),
        }),
        ...(sessionProviders && {
          providers: (source) => sessionProviders(identity.id + ':' + source),
        }),
      });
    } catch (error) {
      failures.push(failure(module, 'create', error, identity));
      continue;
    }

    const trustDomain =
      binding.trustDomain ??
      binding.adapter?.trustDomain ??
      identity.trustDomain ??
      extension.trustDomain;
    const labelled: Binding = {
      ...binding,
      label: identity.label,
      ...(trustDomain && { trustDomain }),
    };
    if (!adapterMatches(labelled, identity.id)) {
      await binding.adapter?.close?.().catch(() => {});
      const error = new Error('Runtime adapter does not match its registration: ' + identity.id);
      failures.push({
        ...failure(module, 'validate', error, identity),
        code: 'runtime_adapter_invalid',
      });
      continue;
    }

    bindings.push(labelled);
  }

  return { bindings, failures };
}

export async function loadRuntimesResilient(
  state: string,
  env: NodeJS.ProcessEnv,
  sessionMcp: (identity: string) => SessionMcpProvider,
  sessionProviders?: (identity: string) => SessionProviderResolver,
  quotaScope?: RuntimeContext['quotaScope'],
  peekQuotaScope?: RuntimeContext['peekQuotaScope'],
): Promise<ResilientRuntimeLoad> {
  const resolved = await resolveRuntimeEntriesResilient(state, env);
  const loaded = await loadRuntimeBindingsResilient(
    resolved.entries,
    state,
    env,
    sessionMcp,
    sessionProviders,
    quotaScope,
    peekQuotaScope,
  );
  return {
    bindings: loaded.bindings,
    failures: [...resolved.failures, ...loaded.failures],
  };
}

export function runtimeFailuresToIssues(failures: readonly RuntimeLoadFailure[]): SourceIssue[] {
  return failures.map((item) => {
    const code = item.code ?? 'runtime_load_failed';
    const severity = normalizeSourceIssueSeverity(code) === 'warning' ? 'warning' : undefined;
    return {
      agent: item.id && agentIdPattern.test(item.id) ? item.id : syntheticRuntimeAgent(item.module),
      code,
      message: item.error,
      ...(severity ? { severity } : {}),
    };
  });
}
