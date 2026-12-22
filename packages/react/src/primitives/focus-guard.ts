const FINE_POINTER_QUERY = '(pointer: fine)';
const NO_HOVER_QUERY = '(hover: none)';
const COMPACT_VIEWPORT_QUERY = '(max-width: 760px)';
const COMPACT_VIEWPORT_MAX_WIDTH = 760;

export interface DesktopFocusOptions extends FocusOptions {
  /** Also select existing input text after focusing (when element supports `.select()`). */
  select?: boolean;
  /** Bypass the pointer guard when explicitly triggered by a physical keyboard shortcut. */
  force?: boolean;
}

export interface FocusableInputLike {
  focus(options?: FocusOptions): void;
}

/**
 * Single source of truth deciding whether opening a modal, sheet, drawer,
 * or searchable picker may auto-focus a text input.
 *
 * Returns `true` only on fine-pointer, hover-capable desktop environments
 * (and never on touch-only or touch-narrow mobile viewports where auto-focus
 * immediately pops the on-screen soft keyboard and obscures half the screen).
 */
export function shouldAutoFocusInput(): boolean {
  if (typeof window === 'undefined') return false;

  if (typeof window.matchMedia === 'function') {
    const hasFinePointer = window.matchMedia(FINE_POINTER_QUERY).matches;
    const hasNoHover = window.matchMedia(NO_HOVER_QUERY).matches;
    if (!hasFinePointer || hasNoHover) return false;

    const maxTouchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints || 0 : 0;
    if (maxTouchPoints > 0 && window.matchMedia(COMPACT_VIEWPORT_QUERY).matches) {
      return false;
    }
    return true;
  }

  // Fallback for minimal DOM environments (e.g. JSDOM without matchMedia):
  // respect explicit narrow viewports, otherwise treat as desktop so unit tests stay deterministic.
  if (
    typeof window.innerWidth === 'number' &&
    window.innerWidth > 0 &&
    window.innerWidth <= COMPACT_VIEWPORT_MAX_WIDTH
  ) {
    return false;
  }
  return true;
}

/**
 * Focus an input / textarea / terminal only when `shouldAutoFocusInput()` is true
 * (or when `options.force` is true for explicit physical keyboard shortcuts).
 * Returns `true` if focus was invoked.
 */
export function focusInputIfDesktop(
  el: FocusableInputLike | null | undefined,
  options?: DesktopFocusOptions,
): boolean {
  if (!el) return false;
  if (!options?.force && !shouldAutoFocusInput()) return false;

  if (options && 'preventScroll' in options) {
    el.focus({ preventScroll: options.preventScroll });
  } else {
    el.focus();
  }
  const selectable = el as Partial<HTMLInputElement>;
  if (options?.select && typeof selectable.select === 'function') {
    selectable.select();
  }
  return true;
}
