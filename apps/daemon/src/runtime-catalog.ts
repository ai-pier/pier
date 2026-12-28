import { NPM_SPEC_PATTERN } from './runtimes.ts';

export type RuntimeSourceKind = 'npm' | 'local' | 'builtin';

export interface RuntimeBilingual {
  readonly zh: string;
  readonly en: string;
}

/**
 * Open-source supported runtime catalog. Every entry maps to a publicly
 * published runtime adapter package; no private or internal runtimes belong here.
 */
export interface BuiltinRuntimeCatalogItem {
  /** Stable management key / CLI shorthand used by install and remove. */
  readonly id: string;
  /** Canonical npm package name (without version). */
  readonly package: string;
  readonly label: RuntimeBilingual;
  readonly description: RuntimeBilingual;
  /** Extra registration options required by preset-shared adapters (ACP). */
  readonly installOptions?: Readonly<Record<string, unknown>>;
  /** Resolved runtime identity when it differs from the catalog key. */
  readonly identityId?: string;
}

export const BUILTIN_RUNTIME_CATALOG: readonly BuiltinRuntimeCatalogItem[] = [
  {
    id: 'codex',
    package: '@ai-pier/runtime-codex',
    label: { zh: 'Codex', en: 'Codex' },
    description: {
      zh: 'OpenAI Codex 命令行运行时。',
      en: 'OpenAI Codex command-line runtime.',
    },
  },
  {
    id: 'claude',
    package: '@ai-pier/runtime-claude',
    label: { zh: 'Claude Code', en: 'Claude Code' },
    description: {
      zh: 'Anthropic Claude Code 运行时。',
      en: 'Anthropic Claude Code runtime.',
    },
  },
  {
    id: 'agy-app',
    package: '@ai-pier/runtime-agy-app',
    label: { zh: 'Agy App', en: 'Agy App' },
    description: {
      zh: 'Agy 桌面应用运行时。',
      en: 'Agy desktop application runtime.',
    },
  },
  {
    id: 'agy',
    package: '@ai-pier/runtime-agy',
    label: { zh: 'Agy CLI', en: 'Agy CLI' },
    description: {
      zh: 'Agy 命令行运行时。',
      en: 'Agy command-line runtime.',
    },
  },
  {
    id: 'pi',
    package: '@ai-pier/runtime-pi',
    label: { zh: 'Pi', en: 'Pi' },
    description: {
      zh: 'Pi 编程智能体运行时。',
      en: 'Pi coding agent runtime.',
    },
  },
  {
    id: 'zcode',
    package: '@ai-pier/runtime-zcode',
    label: { zh: 'ZCode', en: 'ZCode' },
    description: {
      zh: 'ZCode 编程智能体运行时。',
      en: 'ZCode coding agent runtime.',
    },
  },
  {
    id: 'gemini',
    package: '@ai-pier/runtime-acp',
    label: { zh: 'Gemini CLI', en: 'Gemini CLI' },
    description: {
      zh: '通过 ACP 接入 Google Gemini CLI。',
      en: 'Google Gemini CLI via the ACP adapter.',
    },
    installOptions: Object.freeze({ preset: 'gemini' }),
    identityId: 'acp-gemini',
  },
  {
    id: 'opencode',
    package: '@ai-pier/runtime-acp',
    label: { zh: 'OpenCode', en: 'OpenCode' },
    description: {
      zh: '通过 ACP 接入 OpenCode。',
      en: 'OpenCode via the ACP adapter.',
    },
    installOptions: Object.freeze({ preset: 'opencode' }),
    identityId: 'acp-opencode',
  },
];

export const builtinRuntimeCatalogById = new Map(
  BUILTIN_RUNTIME_CATALOG.map((item) => [item.id, item]),
);

export function isValidNpmSpec(spec: string): boolean {
  return NPM_SPEC_PATTERN.test(spec.trim());
}

/** Registry URLs must be explicit http(s) endpoints; reject schemes and junk. */
export function isValidRegistryUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface RuntimeManagementIssue {
  readonly error: string;
  readonly hint?: string;
  /**
   * `warning` is a soft capability gap (e.g. the CLI binary is not installed).
   * Absent/`error` is a real load or source failure and stays red.
   */
  readonly severity?: 'error' | 'warning';
  readonly code?: string;
  /**
   * `load` is an extension/runtime load failure (always red); `catalog` is a
   * live source observation such as a missing CLI or partial degradation.
   */
  readonly origin?: 'load' | 'catalog';
}

export type RuntimeLocalEnvironmentStatus = 'ready' | 'missing' | 'incompatible' | 'unknown';

export interface RuntimeLocalEnvironment {
  readonly status: RuntimeLocalEnvironmentStatus;
  readonly detectedVersion?: string;
  readonly summary: string;
  readonly summaryZh: string;
  readonly hint?: string;
  readonly hintZh?: string;
}

export interface RuntimeRemoteIssue {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly agent: string;
  readonly code?: string;
  readonly error: string;
  readonly severity: 'error' | 'warning';
}

export interface RuntimeManagementEntry {
  id: string;
  label: string;
  labelZh?: string;
  description?: string;
  descriptionZh?: string;
  packageSpec?: string;
  registry?: string;
  version?: string;
  module?: string;
  builtin: boolean;
  installed: boolean;
  active: boolean;
  managed: boolean;
  canReinstall: boolean;
  sourceKind: RuntimeSourceKind;
  reinstallReason?: string;
  issue?: RuntimeManagementIssue;
  localEnvironment?: RuntimeLocalEnvironment;
}

export interface RuntimeManagementInventory {
  entries: RuntimeManagementEntry[];
  restartRequired: boolean;
  /** Decorated by HTTP routes; the factory itself never reports the capability. */
  canSelfRestart?: boolean;
  issues?: RuntimeManagementIssue[];
  remoteIssues?: RuntimeRemoteIssue[];
}

export type RuntimeChange =
  | { action: 'install'; id?: string; package?: string; registry?: string }
  | { action: 'reinstall'; id: string }
  | { action: 'remove'; id: string };

/** Fault-isolated runtime failure supplied by the host when available. */
export interface RuntimeFailure {
  id?: string;
  module?: string;
  error: string;
  hint?: string;
  code?: string;
}

export type RuntimeManagement = (
  change?: RuntimeChange,
  runtimeFailures?: readonly RuntimeFailure[],
) => Promise<RuntimeManagementInventory>;

export interface ActiveRuntimeSource {
  id: string;
  label?: string;
}
