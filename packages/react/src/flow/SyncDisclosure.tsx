import { useId, useState, type ReactNode } from 'react';

export function SyncDisclosure({
  label,
  syncing,
  testId,
  children,
}: {
  label: string;
  syncing?: boolean;
  testId: string;
  children: ReactNode;
}) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  return (
    <div data-pier-ui="" className="flow-unlinked" data-testid={testId}>
      <button
        type="button"
        className="flow-sync-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        {syncing && <span className="flow-sync-dot" aria-hidden="true" />}
        <span className="flow-sync-label" aria-live="polite">
          {label}
        </span>
        <span className="flow-sync-chevron" aria-hidden="true" />
      </button>
      <div id={panelId} className="flow-sync-body" hidden={!open}>
        {open && children}
      </div>
    </div>
  );
}
