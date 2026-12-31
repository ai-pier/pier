export const MAINTENANCE_RELOAD_GUARD_KEY = 'ai-pier.maintenance-reload-guard';
export const RECOVERY_UI_STATE_KEY = 'ai-pier.recovery-ui-state';
export const DEFAULT_RELOAD_GUARD_WINDOW_MS = 15_000;
export const RECOVERY_UI_STATE_TTL_MS = 5 * 60_000;

export interface MaintenanceStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface MaintenanceReloadGuardOptions {
  readonly storage?: MaintenanceStorageLike | null;
  readonly nowMs?: number;
  readonly windowMs?: number;
}

export interface RecoveryUiStateSnapshot {
  readonly selectedSessionId?: string;
  readonly scrollTop?: number;
  readonly view?: string;
  readonly savedAtMs: number;
}

interface StoredReloadGuard {
  readonly gen: string;
  readonly at: number;
  readonly count: number;
}

function defaultSessionStorage(): MaintenanceStorageLike | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function parseGuardRecord(raw: string | null): StoredReloadGuard | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const rec = parsed as { gen?: unknown; at?: unknown; count?: unknown };
    if (
      typeof rec.gen === 'string' &&
      rec.gen.length > 0 &&
      typeof rec.at === 'number' &&
      Number.isFinite(rec.at) &&
      typeof rec.count === 'number' &&
      Number.isFinite(rec.count)
    ) {
      return { gen: rec.gen, at: rec.at, count: rec.count };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Prevent reload loops for the same server generation (`instanceId` / `webBuildId`).
 * Permits at most one automatic reload per generation within `windowMs` (default 15s).
 * Fails closed when `sessionStorage` is unavailable or write fails.
 */
export function tryAcquireMaintenanceReloadLock(
  generation: string,
  options: MaintenanceReloadGuardOptions = {},
): boolean {
  const gen = generation.trim();
  if (!gen) return false;
  const storage = options.storage !== undefined ? options.storage : defaultSessionStorage();
  if (!storage) return false;
  const nowMs = options.nowMs ?? Date.now();
  const windowMs = Math.max(1_000, Math.trunc(options.windowMs ?? DEFAULT_RELOAD_GUARD_WINDOW_MS));
  try {
    const prev = parseGuardRecord(storage.getItem(MAINTENANCE_RELOAD_GUARD_KEY));
    if (prev && prev.gen === gen && nowMs - prev.at < windowMs && prev.count >= 1) {
      return false;
    }
    const next: StoredReloadGuard = { gen, at: nowMs, count: 1 };
    storage.setItem(MAINTENANCE_RELOAD_GUARD_KEY, JSON.stringify(next));
    return true;
  } catch (error) {
    if (typeof console !== 'undefined' && typeof console.debug === 'function') {
      console.debug('[ai-pier] Failed to persist maintenance reload guard:', error);
    }
    return false;
  }
}

export function clearMaintenanceReloadLock(
  currentGeneration?: string,
  options: MaintenanceReloadGuardOptions = {},
): void {
  const storage = options.storage !== undefined ? options.storage : defaultSessionStorage();
  if (!storage) return;
  try {
    const prev = parseGuardRecord(storage.getItem(MAINTENANCE_RELOAD_GUARD_KEY));
    if (!prev) return;
    if (!currentGeneration || prev.gen !== currentGeneration) {
      if (typeof storage.removeItem === 'function') {
        storage.removeItem(MAINTENANCE_RELOAD_GUARD_KEY);
      } else {
        storage.setItem(MAINTENANCE_RELOAD_GUARD_KEY, '');
      }
    }
  } catch (error) {
    if (typeof console !== 'undefined' && typeof console.debug === 'function') {
      console.debug('[ai-pier] Failed to clear maintenance reload guard:', error);
    }
  }
}

/**
 * Persist non-sensitive UI anchors (selected session, scroll offset, active view) in
 * `sessionStorage` prior to a controlled reload. Never stores tokens or message text.
 */
export function saveRecoveryUiState(
  state: Omit<RecoveryUiStateSnapshot, 'savedAtMs'>,
  options?: { storage?: MaintenanceStorageLike | null; nowMs?: number },
): void {
  const storage = options?.storage !== undefined ? options.storage : defaultSessionStorage();
  if (!storage) return;
  const payload: RecoveryUiStateSnapshot = {
    ...(typeof state.selectedSessionId === 'string' && state.selectedSessionId
      ? { selectedSessionId: state.selectedSessionId.slice(0, 200) }
      : {}),
    ...(typeof state.scrollTop === 'number' &&
    Number.isFinite(state.scrollTop) &&
    state.scrollTop >= 0
      ? { scrollTop: Math.round(state.scrollTop) }
      : {}),
    ...(typeof state.view === 'string' && state.view ? { view: state.view.slice(0, 64) } : {}),
    savedAtMs: options?.nowMs ?? Date.now(),
  };
  try {
    storage.setItem(RECOVERY_UI_STATE_KEY, JSON.stringify(payload));
  } catch (error) {
    if (typeof console !== 'undefined' && typeof console.debug === 'function') {
      console.debug('[ai-pier] Failed to save recovery UI state:', error);
    }
  }
}

export function consumeRecoveryUiState(options?: {
  storage?: MaintenanceStorageLike | null;
  nowMs?: number;
}): RecoveryUiStateSnapshot | undefined {
  const storage = options?.storage !== undefined ? options.storage : defaultSessionStorage();
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(RECOVERY_UI_STATE_KEY);
    if (typeof storage.removeItem === 'function') {
      storage.removeItem(RECOVERY_UI_STATE_KEY);
    } else if (raw) {
      storage.setItem(RECOVERY_UI_STATE_KEY, '');
    }
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const rec = parsed as {
      selectedSessionId?: unknown;
      scrollTop?: unknown;
      view?: unknown;
      savedAtMs?: unknown;
    };
    const nowMs = options?.nowMs ?? Date.now();
    if (
      typeof rec.savedAtMs !== 'number' ||
      !Number.isFinite(rec.savedAtMs) ||
      nowMs - rec.savedAtMs > RECOVERY_UI_STATE_TTL_MS
    ) {
      return undefined;
    }
    return {
      ...(typeof rec.selectedSessionId === 'string' && {
        selectedSessionId: rec.selectedSessionId,
      }),
      ...(typeof rec.scrollTop === 'number' &&
        Number.isFinite(rec.scrollTop) && {
          scrollTop: rec.scrollTop,
        }),
      ...(typeof rec.view === 'string' && { view: rec.view }),
      savedAtMs: rec.savedAtMs,
    };
  } catch {
    return undefined;
  }
}
