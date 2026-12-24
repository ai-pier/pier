import { useLayoutEffect, useRef } from 'react';
import type { PierClient } from '@ai-pier/sdk';
import { BrandMark } from './AgentLogo.tsx';
import { useLocale } from './i18n.tsx';
import { usePwaInstall, type PwaInstallTarget } from './pwa-install.ts';
import { PwaInstallControl } from './PwaInstallControl.tsx';

export function InstallAppDialog({
  client,
  initialTarget,
  close,
}: {
  client: PierClient;
  initialTarget?: PwaInstallTarget;
  close(): void;
}) {
  const { pick } = useLocale();
  const pwa = usePwaInstall();
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(close);
  useLayoutEffect(() => {
    closeRef.current = close;
  }, [close]);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      if (document.querySelector('[data-confirm-dialog-layer]')) return;
      const targetDialog = event.target instanceof Element && event.target.closest('dialog[open]');
      if (targetDialog && targetDialog !== dialog) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeRef.current();
    }
    dialog.showModal();
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-labelledby="install-app-title"
      className="install-app-dialog"
      data-testid="install-app-dialog"
      data-status={pwa.status}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <header>
        <BrandMark size={32} />
        <h2 id="install-app-title">{pick('安装 AI Pier', 'Install AI Pier')}</h2>
        <button type="button" aria-label={pick('关闭', 'Close')} onClick={close}>
          ×
        </button>
      </header>
      <PwaInstallControl pwa={pwa} client={client} initialTarget={initialTarget} inDialog />
    </dialog>
  );
}
