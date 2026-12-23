import type { Adapter } from './adapter.ts';
import { PierError } from './error.ts';
import { CLI_NOT_INSTALLED_CODE, type SourceIssueSeverity } from './issues.ts';

/**
 * Minimal, open-source-neutral CLI installation commands for well-known public
 * coding-agent runtimes. Unknown or custom runtimes intentionally omit a
 * hardcoded package name and rely on generic PATH guidance.
 */
const PUBLIC_CLI_INSTALL_COMMANDS: Readonly<Record<string, string>> = {
  codex: 'npm i -g @openai/codex',
  claude: 'npm i -g @anthropic-ai/claude-code',
};

const PUBLIC_AGENT_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
};

const INSTALL_HINT_PATTERN = /\b(?:npm\s+i(?:nstall)?|pnpm\s+add|brew\s+install|curl\s)/i;
const MAX_CAUSE_DEPTH = 4;

/** Return the minimal public install command for a known open-source CLI runtime. */
export function cliInstallCommand(agent: string): string | undefined {
  return Object.hasOwn(PUBLIC_CLI_INSTALL_COMMANDS, agent)
    ? PUBLIC_CLI_INSTALL_COMMANDS[agent]
    : undefined;
}

function displayAgentLabel(agent: string, label?: string): string {
  const trimmed = label?.trim();
  if (trimmed) return trimmed;
  return Object.hasOwn(PUBLIC_AGENT_LABELS, agent) ? PUBLIC_AGENT_LABELS[agent] : agent;
}

/**
 * Detect whether an error (or its bounded cause chain) represents a missing
 * executable (`ENOENT`).
 */
export function isEnoentError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === 'object'; depth++) {
    const record = current as { code?: unknown; errno?: unknown; cause?: unknown };
    if (record.code === 'ENOENT') return true;
    current = record.cause;
  }
  return false;
}

/** True when an error directly indicates a missing runtime CLI binary. */
export function isCliNotInstalledError(error: unknown): boolean {
  if (error instanceof PierError && error.code === CLI_NOT_INSTALLED_CODE) return true;
  return isEnoentError(error);
}

/**
 * Enrich a `cli_not_installed` message with an actionable minimal install
 * command when one is known and not already present in the message.
 */
export function formatCliNotInstalledMessage(
  agent: string,
  existingMessage?: string,
  label?: string,
): string {
  const installCmd = cliInstallCommand(agent);
  const trimmed = existingMessage?.trim();
  if (trimmed) {
    if (!installCmd || trimmed.includes(installCmd) || INSTALL_HINT_PATTERN.test(trimmed)) {
      return trimmed;
    }
    const base = trimmed.replace(/[。.]$/, '');
    return `${base}。可先执行 \`${installCmd}\` 安装并确认其在 PATH 中后重试。`;
  }
  const name = displayAgentLabel(agent, label);
  if (installCmd) {
    return `未检测到本机 ${name} CLI，请先执行 \`${installCmd}\` 安装（或检查 PATH）后重试。`;
  }
  return `未检测到本机 ${name} CLI，安装后即可使用（或检查 PATH）。`;
}

/** Build a canonical 503 `cli_not_installed` PierError with actionable install guidance. */
export function createCliNotInstalledError(
  agent: string,
  existingMessage?: string,
  label?: string,
  severity: SourceIssueSeverity = 'warning',
  details?: unknown,
): PierError {
  return new PierError(
    CLI_NOT_INSTALLED_CODE,
    formatCliNotInstalledMessage(agent, existingMessage, label),
    503,
    severity,
    details,
  );
}

/**
 * Convert a direct `cli_not_installed` or `ENOENT` error into a canonical
 * 503 `cli_not_installed` PierError with actionable install guidance.
 */
export function normalizeCliNotInstalledError(
  agent: string,
  error: unknown,
  label?: string,
): PierError | undefined {
  if (error instanceof PierError && error.code === CLI_NOT_INSTALLED_CODE) {
    return createCliNotInstalledError(
      agent,
      error.message,
      label,
      error.severity ?? 'warning',
      error.details,
    );
  }
  if (isEnoentError(error)) {
    return createCliNotInstalledError(agent, undefined, label);
  }
  return undefined;
}

const PERMISSION_CLI_PROBE_TIMEOUT_MS = 3_000;

/**
 * Some external runtime adapters wrap an ENOENT binary spawn failure inside
 * `permissionModes()` as a generic `502 permissions_unavailable`. Probe the
 * adapter's lightweight indexed list check to verify whether the real root
 * cause is `cli_not_installed` before surfacing that 502.
 */
async function detectAdapterCliNotInstalled(
  adapter: Adapter,
  label?: string,
): Promise<PierError | undefined> {
  let reported: PierError | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const probe = Promise.resolve()
      .then(() =>
        adapter.list((issue) => {
          if (!reported && issue.code === CLI_NOT_INSTALLED_CODE) {
            reported = createCliNotInstalledError(
              adapter.agent,
              issue.message,
              label,
              issue.severity ?? 'warning',
              issue.details,
            );
          }
        }, 'indexed'),
      )
      .then(
        () => reported,
        (error) => reported ?? normalizeCliNotInstalledError(adapter.agent, error, label),
      );
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), PERMISSION_CLI_PROBE_TIMEOUT_MS);
      timer.unref?.();
    });
    const outcome = await Promise.race([probe, timeout]);
    void probe.catch(() => undefined);
    return outcome ?? reported;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Query `adapter.permissionModes(nativeId)` and ensure a missing CLI root cause
 * (`cli_not_installed`, `ENOENT`, or a 502 `permissions_unavailable` emitted
 * because the CLI is absent) always surfaces as 503 `cli_not_installed` with
 * actionable installation guidance.
 */
export async function resolveAdapterPermissionModes(
  adapter: Adapter,
  nativeId?: string,
  label?: string,
) {
  if (!adapter.permissionModes) return [];
  try {
    return await adapter.permissionModes(nativeId);
  } catch (error) {
    const directMissing = normalizeCliNotInstalledError(adapter.agent, error, label);
    if (directMissing) throw directMissing;
    if (
      error instanceof PierError &&
      error.code === 'permissions_unavailable' &&
      error.status === 502
    ) {
      const missing = await detectAdapterCliNotInstalled(adapter, label);
      if (missing) throw missing;
    }
    throw error;
  }
}
