import { memo, useCallback, useMemo, useRef, useState } from 'react';
import type { PierWebSlotContexts, SidebarSessionRowOptions } from '@ai-pier/core/plugin';
import { PierPluginSlot } from '../PierPluginHost.tsx';
import { SessionRow, type RowContext } from './SessionRow.tsx';

export type SidebarTreeContext = Omit<PierWebSlotContexts['sidebar.top'], 'mountSessionRow'>;

// A row update must not feed a new context back to the plugin that sent it.
export const SidebarTree = memo(function SidebarTree({
  context,
  rows,
  selectedSessionId,
  openMenuSessionId,
}: {
  context: SidebarTreeContext;
  rows: RowContext;
  selectedSessionId?: string;
  openMenuSessionId?: string;
}) {
  const [pluginRows, setPluginRows] = useState<
    Array<{ key: number; container: HTMLElement; options: SidebarSessionRowOptions }>
  >([]);
  const nextPluginRowKey = useRef(1);
  const mountSessionRow = useCallback(
    (container: HTMLElement, initial: SidebarSessionRowOptions) => {
      const key = nextPluginRowKey.current++;
      setPluginRows((prev) => [...prev, { key, container, options: initial }]);
      return {
        update(next: SidebarSessionRowOptions) {
          setPluginRows((prev) =>
            prev.map((row) => (row.key === key ? { ...row, options: next } : row)),
          );
        },
        dispose() {
          setPluginRows((prev) => prev.filter((row) => row.key !== key));
        },
      };
    },
    [],
  );

  const slot = useMemo(
    () => (
      <PierPluginSlot
        host={rows.host}
        name="sidebar.top"
        context={{ ...context, mountSessionRow }}
      />
    ),
    [rows.host, context, mountSessionRow],
  );
  return (
    <>
      {slot}
      {pluginRows.map((row) => (
        <SessionRow
          key={row.key}
          container={row.container}
          options={row.options}
          context={rows}
          selected={row.options.selected ?? row.options.session.id === selectedSessionId}
          menuOpen={openMenuSessionId === row.options.session.id}
        />
      ))}
    </>
  );
});
