function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/**
 * Estimate visual width units of a table cell's plain text (wide CJK/fullwidth
 * characters count as 2 units, narrow characters as 1).
 */
export function measureCellUnits(text: string): number {
  let units = 0;
  const normalized = text.trim().replace(/\s+/g, ' ');
  for (const ch of normalized) {
    units += isWideCodePoint(ch.codePointAt(0) ?? 0) ? 2 : 1;
  }
  return units;
}

export type TableCellWidthTier = 'sm' | 'md' | 'lg';

/**
 * Bucket a body cell's text width so multi-column tables reserve readable
 * minimum column widths for prose/code cells while keeping short cells compact.
 */
export function classifyTableCellTier(text: string): TableCellWidthTier | undefined {
  const units = measureCellUnits(text);
  if (units >= 80) return 'lg';
  if (units >= 28) return 'md';
  if (units >= 14) return 'sm';
  return undefined;
}

/** Allow unusually long header labels to wrap cleanly instead of over-widening a column. */
export function shouldWrapTableHeader(text: string): boolean {
  return measureCellUnits(text) > 24;
}
