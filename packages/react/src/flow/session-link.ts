const WORKSPACE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,255}$/;

function isValidWorkspaceSessionId(value: string): boolean {
  return WORKSPACE_SESSION_ID_PATTERN.test(value) && !value.includes('..');
}

function extractSessionFromHash(hash: string): string | undefined {
  if (!hash) return undefined;
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return undefined;
  const params = new URLSearchParams(raw);
  const candidate = params.get('session')?.trim();
  if (!candidate || !isValidWorkspaceSessionId(candidate)) return undefined;
  return candidate;
}

/**
 * Recognizes same-workspace session links (`#session=<id>`, `/#session=<id>`, or same-origin URL
 * with `#session=<id>`) while preserving full public IDs and leaving external / file links alone.
 */
export function parseWorkspaceSessionLink(
  href: string | undefined,
  baseOrigin?: string,
): string | undefined {
  if (typeof href !== 'string') return undefined;
  const trimmed = href.trim();
  if (!trimmed || trimmed.toLowerCase().startsWith('file:')) return undefined;

  if (trimmed.startsWith('#')) {
    return extractSessionFromHash(trimmed);
  }

  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    try {
      const parsed = new URL(trimmed, 'http://pier.local');
      return extractSessionFromHash(parsed.hash);
    } catch {
      return undefined;
    }
  }

  if (trimmed.startsWith('?')) {
    try {
      const parsed = new URL('/' + trimmed, 'http://pier.local');
      return extractSessionFromHash(parsed.hash);
    } catch {
      return undefined;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    const expectedOrigin =
      baseOrigin ?? (typeof window !== 'undefined' ? window.location.origin : undefined);
    if (!expectedOrigin || parsed.origin !== expectedOrigin) return undefined;
    return extractSessionFromHash(parsed.hash);
  } catch {
    return undefined;
  }
}
