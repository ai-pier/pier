export type BrowserActionResult = { ok: true } | { ok: false; reason: string };

function formatErrorReason(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return String(error || 'unknown error');
}

export async function copyTextSafely(text: string): Promise<BrowserActionResult> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    return { ok: false, reason: 'Clipboard API unavailable' };
  }
  try {
    await navigator.clipboard.writeText(text);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: formatErrorReason(error) };
  }
}

export function syncUrlSearchParam(key: string, value: string): BrowserActionResult {
  if (typeof window === 'undefined') {
    return { ok: false, reason: 'Window unavailable' };
  }
  try {
    const url = new URL(window.location.href);
    url.searchParams.set(key, value);
    window.history.replaceState(null, '', url);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: formatErrorReason(error) };
  }
}
