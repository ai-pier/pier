import { isValidElement, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import type { Components } from 'react-markdown';
import { classifyTableCellTier, shouldWrapTableHeader } from './markdown-table-sizing.ts';

function extractCellText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractCellText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractCellText(node.props.children);
  }
  return '';
}

export function MarkdownTable({ children }: { children?: ReactNode }) {
  return (
    <div className="markdown-table-wrap">
      <table>{children}</table>
    </div>
  );
}

export function MarkdownTableHeader({
  children,
  style,
  colSpan,
  rowSpan,
  scope,
}: ComponentPropsWithoutRef<'th'>) {
  const wrap = shouldWrapTableHeader(extractCellText(children));
  return (
    <th
      style={style}
      colSpan={colSpan}
      rowSpan={rowSpan}
      scope={scope}
      data-cell-wrap={wrap ? 'true' : undefined}
    >
      {children}
    </th>
  );
}

export function MarkdownTableCell({
  children,
  style,
  colSpan,
  rowSpan,
}: ComponentPropsWithoutRef<'td'>) {
  const tier = classifyTableCellTier(extractCellText(children));
  return (
    <td style={style} colSpan={colSpan} rowSpan={rowSpan} data-cell-tier={tier}>
      {children}
    </td>
  );
}

export const markdownTableComponents: Pick<Components, 'table' | 'th' | 'td'> = {
  table: MarkdownTable,
  th: MarkdownTableHeader,
  td: MarkdownTableCell,
};
