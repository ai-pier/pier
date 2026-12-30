import { useCallback, useEffect, useRef, useState } from 'react';
import type { Session } from '@ai-pier/core';
import { pushOverlay, releaseOverlays, useMobileOverlay } from './useMobileNavStack.ts';

export function useWorkspaceModalOverlays() {
  const [showDevices, setShowDevices] = useState(false);
  const [showProviders, setShowProviders] = useState(false);
  const [showProtocol, setShowProtocol] = useState(false);
  const [shareTarget, setShareTarget] = useState<Session | null>(null);

  useMobileOverlay(Boolean(shareTarget), 'share', () => setShareTarget(null));
  useMobileOverlay(showProtocol, 'protocol', () => setShowProtocol(false));
  useMobileOverlay(showDevices, 'devices', () => setShowDevices(false));
  useMobileOverlay(showProviders, 'providers', () => setShowProviders(false));

  const closeModalOverlays = useCallback(() => {
    setShareTarget(null);
    setShowProtocol(false);
    setShowDevices(false);
    setShowProviders(false);
  }, []);

  const openMobileOverlay = useCallback(
    (kind: 'devices' | 'providers') =>
      kind === 'devices' ? setShowDevices(true) : setShowProviders(true),
    [],
  );

  return {
    showDevices,
    setShowDevices,
    showProviders,
    setShowProviders,
    showProtocol,
    setShowProtocol,
    shareTarget,
    setShareTarget,
    anyModalOpen: showDevices || showProviders || showProtocol || Boolean(shareTarget),
    closeModalOverlays,
    openMobileOverlay,
  };
}

/**
 * Synchronizes the unified side-pane visit stack with the mobile browser history
 * overlay stack so system Back walks visited tabs (`D -> C -> B -> close -> A`)
 * while preserving the main `#session=A` URL.
 */
export function useSidePaneNavigation({
  open,
  isMobileViewport,
  visitDepth,
  onStepBack,
}: {
  open: boolean;
  isMobileViewport: boolean;
  visitDepth: number;
  onStepBack(): void;
}) {
  const releasesRef = useRef<Array<() => void>>([]);
  const releasingRef = useRef(false);
  const onStepBackRef = useRef(onStepBack);
  onStepBackRef.current = onStepBack;
  const [openSheetCount, setOpenSheetCount] = useState(0);

  const targetDepth = isMobileViewport && open ? Math.max(1, visitDepth) : 0;

  useEffect(() => {
    // Never splice underlying side-pane overlay steps while a child sheet sits above them
    // in the mobile nav stack; reconcile as soon as the sheet closes.
    if (openSheetCount > 0) return;
    const releases = releasesRef.current;
    if (targetDepth > releases.length) {
      for (let i = releases.length; i < targetDepth; i += 1) {
        const release = pushOverlay(`side-pane-step-${i}`, () => {
          if (releasingRef.current) return;
          releasesRef.current.pop();
          onStepBackRef.current();
        });
        releases.push(release);
      }
      return;
    }
    if (targetDepth < releases.length) {
      const removed = releases.splice(targetDepth);
      if (removed.length > 0) {
        releasingRef.current = true;
        try {
          releaseOverlays(removed);
        } finally {
          releasingRef.current = false;
        }
      }
    }
  }, [targetDepth, openSheetCount]);

  useEffect(() => {
    return () => {
      const releases = releasesRef.current.splice(0);
      if (releases.length > 0) {
        releasingRef.current = true;
        try {
          releaseOverlays(releases);
        } finally {
          releasingRef.current = false;
        }
      }
    };
  }, []);

  const pushDrawerSheetOverlay = useCallback((onDismiss: () => void) => {
    let active = true;
    setOpenSheetCount((n) => n + 1);
    const release = pushOverlay('side-pane-sheet', () => {
      if (active) {
        active = false;
        setOpenSheetCount((n) => Math.max(0, n - 1));
      }
      onDismiss();
    });
    return () => {
      if (active) {
        active = false;
        setOpenSheetCount((n) => Math.max(0, n - 1));
      }
      release();
    };
  }, []);

  return { pushDrawerSheetOverlay };
}
