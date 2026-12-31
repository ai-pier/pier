export interface ReadinessCheck {
  readonly name: string;
  /** Non-critical checks are reported in detail output without blocking `/readyz`. Defaults to true. */
  readonly critical?: boolean;
  readonly timeoutMs?: number;
  check(): boolean | Promise<boolean>;
}

export interface ReadinessEvaluation {
  readonly ok: boolean;
  readonly status: 'ready' | 'shutting_down' | 'not_ready';
  readonly checks: Readonly<Record<string, boolean>>;
  readonly failedChecks: readonly string[];
}

export interface EvaluateReadinessInput {
  readonly draining: boolean;
  readonly storagePing: () => Promise<boolean>;
  readonly defaultTimeoutMs?: number;
}

const DEFAULT_CHECK_TIMEOUT_MS = 1_500;

async function runBoundedCheck(
  fn: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race<boolean>([
      Promise.resolve()
        .then(() => fn())
        .then((value) => value === true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(10, Math.trunc(timeoutMs)));
        timer.unref?.();
      }),
    ]);
    return result === true;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Pluggable readiness gate backing `GET /readyz`.
 *
 * Keeps `/readyz` fast, bounded, and fail-closed:
 * - Returns `shutting_down` synchronously as soon as admission closes.
 * - Verifies backing storage connectivity plus any registered critical lifecycle checks
 *   (e.g. schema migrations, catalog baseline readiness, broker handshake availability).
 * - Never throws unhandled exceptions or exposes sensitive runtime internals.
 */
export class ReadinessRegistry {
  private readonly checks = new Map<string, ReadinessCheck>();

  register(check: ReadinessCheck): () => void {
    const name = check.name.trim();
    if (!name) throw new Error('Readiness check name must be non-empty.');
    this.checks.set(name, { ...check, name });
    return () => {
      if (this.checks.get(name)?.check === check.check) {
        this.checks.delete(name);
      }
    };
  }

  listNames(): readonly string[] {
    return [...this.checks.keys()];
  }

  async evaluate(input: EvaluateReadinessInput): Promise<ReadinessEvaluation> {
    if (input.draining) {
      return {
        ok: false,
        status: 'shutting_down',
        checks: { admission: false },
        failedChecks: ['admission'],
      };
    }

    const defaultTimeoutMs = input.defaultTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
    const results: Record<string, boolean> = { admission: true };
    const failedChecks: string[] = [];

    const storageOk = await runBoundedCheck(input.storagePing, defaultTimeoutMs);
    results.storage = storageOk;
    if (!storageOk) {
      failedChecks.push('storage');
    }

    const registered = [...this.checks.values()];
    if (registered.length > 0) {
      const settled = await Promise.all(
        registered.map(async (entry) => ({
          entry,
          ok: await runBoundedCheck(entry.check, entry.timeoutMs ?? defaultTimeoutMs),
        })),
      );
      for (const { entry, ok } of settled) {
        results[entry.name] = ok;
        if (!ok && entry.critical !== false) {
          failedChecks.push(entry.name);
        }
      }
    }

    if (failedChecks.length > 0) {
      return {
        ok: false,
        status: 'not_ready',
        checks: results,
        failedChecks,
      };
    }

    return {
      ok: true,
      status: 'ready',
      checks: results,
      failedChecks: [],
    };
  }
}
