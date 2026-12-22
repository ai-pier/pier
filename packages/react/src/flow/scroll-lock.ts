/**
 * Reference-counted `document.body` scroll lock so nested or sequential
 * bottom sheets and modals always restore the exact original inline overflow.
 */
let activeLocks = 0;
let savedBodyOverflow = '';

export function acquireBodyScrollLock(): () => void {
  if (typeof document === 'undefined' || !document.body) {
    return () => {};
  }
  if (activeLocks === 0) {
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  activeLocks += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeLocks = Math.max(0, activeLocks - 1);
    if (activeLocks === 0 && typeof document !== 'undefined' && document.body) {
      document.body.style.overflow = savedBodyOverflow;
      savedBodyOverflow = '';
    }
  };
}
