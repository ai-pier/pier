const EXPLICIT_REQUEST_ID_PATTERN =
  /(?:请求\s+|(?:request(?:Id|_id)|reqId)\s*[:=\s]\s*)([A-Za-z0-9][A-Za-z0-9._-]{5,127})/i;
const PAREN_REQUEST_ID_PATTERN = /\(\s*request\s+([A-Za-z0-9][A-Za-z0-9._-]{5,127})\s*\)/i;

export function extractRequestIdFromError(message?: string | null): string | undefined {
  if (!message) return undefined;
  const match = EXPLICIT_REQUEST_ID_PATTERN.exec(message) ?? PAREN_REQUEST_ID_PATTERN.exec(message);
  if (!match?.[1]) return undefined;
  return match[1].replace(/[)）.,;。]+$/g, '') || undefined;
}
